import AppKit
import Foundation
import Observation

/// Start and stop timers from a phone, through the relay and the web app in remote/.
///
/// Each paired phone has its own key and its own box on the relay. The Mac seals its timers
/// into every phone's box whenever they change, and keeps a socket open to each so the phones
/// see it online. A phone's starts and stops wait in its box, with the time they were tapped,
/// until the Mac applies them: straight away when it's awake, or when it wakes. Pairing goes
/// through one more box, made from the code in Preferences, which changes after each phone pairs.
@MainActor
@Observable
final class Remote {
    struct Phone: Codable, Identifiable, Hashable {
        /// Its key, base64. Its box comes from this.
        var key: String
        var name: String
        var pairedAt: Date
        var lastUsed: Date?
        /// The last of its commands applied, so none is applied twice.
        var applied = 0

        var id: String { key }
        var box: RemoteBox { RemoteBox(secret: Data(base64Encoded: key) ?? Data()) }
    }

    private(set) var phones: [Phone] = []
    /// The code in the QR code, base64url.
    private(set) var pairingCode = Data.random(count: 16).base64URL

    var pairingURL: URL {
        URL(string: RemoteRelay.webAppURL.absoluteString + "#p=" + pairingCode)!
    }

    @ObservationIgnored private let store: TimeStore
    @ObservationIgnored private let prefs: Preferences
    @ObservationIgnored private let fileURL: URL
    @ObservationIgnored private var sockets: [String: RemoteSocket] = [:]
    @ObservationIgnored private var syncing: Set<String> = []
    @ObservationIgnored private var resync: Set<String> = []
    @ObservationIgnored private var published: [String: RemoteState] = [:]
    @ObservationIgnored private var publishTask: Task<Void, Never>?
    @ObservationIgnored private var retryDelay: TimeInterval = 2
    @ObservationIgnored private var isAsleep = false
    @ObservationIgnored private var observers: [NSObjectProtocol] = []

    private var pairingBox: RemoteBox { RemoteBox(secret: Data(base64URL: pairingCode) ?? Data()) }
    private var isOn: Bool { prefs.remoteEnabled && !isAsleep }

    init(store: TimeStore, prefs: Preferences, fileURL: URL = Remote.defaultFileURL) {
        self.store = store
        self.prefs = prefs
        self.fileURL = fileURL
        load()
    }

    nonisolated static var defaultFileURL: URL {
        TimeStore.defaultFileURL.deletingLastPathComponent().appendingPathComponent("remote.json")
    }

    // MARK: Running

    func start() {
        store.onChange = { [weak self] in self?.schedulePublish() }
        let center = NSWorkspace.shared.notificationCenter
        observers = [
            center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.sleep() }
            },
            center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.wake() }
            },
        ]
        connect()
    }

    /// Turning Remote on or off in Preferences.
    func setEnabled(_ on: Bool) {
        prefs.remoteEnabled = on
        if on { connect() } else { disconnect() }
    }

    private func connect() {
        guard isOn else { return }
        open(pairingBox)
        for phone in phones { open(phone.box) }
    }

    private func disconnect() {
        publishTask?.cancel()
        for socket in sockets.values { socket.close() }
        sockets = [:]
        published = [:]
    }

    /// Opens a socket to the box, then catches up with it.
    private func open(_ box: RemoteBox) {
        guard sockets[box.id] == nil else { return }
        sockets[box.id] = RemoteSocket(box: box, onCommands: { [weak self] in
            self?.sync(box.id)
        }, onClose: { [weak self] unpaired in
            self?.socketClosed(box.id, unpaired: unpaired)
        })
        sync(box.id)
    }

    private func socketClosed(_ id: String, unpaired: Bool) {
        sockets[id] = nil
        published[id] = nil
        if unpaired, let phone = phones.first(where: { $0.box.id == id }) {
            unpair(phone)
            return
        }
        // Try again, waiting longer each time it doesn't work.
        let delay = retryDelay
        retryDelay = min(retryDelay * 2, 120)
        Task {
            try? await Task.sleep(for: .seconds(delay))
            connect()
        }
    }

    private func sleep() {
        guard prefs.remoteEnabled else { return }
        isAsleep = true
        publishTask?.cancel()
        // Say so on the way out, so the phones show "asleep" rather than "offline".
        let sockets = self.sockets
        self.sockets = [:]
        Task {
            await publishAll(away: "asleep")
            for socket in sockets.values { socket.close() }
        }
    }

    private func wake() {
        isAsleep = false
        retryDelay = 2
        // The network usually takes a moment to come back.
        Task {
            try? await Task.sleep(for: .seconds(2))
            connect()
        }
    }

    // MARK: Syncing

    /// Reads a box, applies what's waiting in it, and brings the phone's copy of the timers up to date.
    private func sync(_ id: String) {
        guard isOn else { return }
        if syncing.contains(id) {
            resync.insert(id)
            return
        }
        syncing.insert(id)
        Task {
            defer {
                syncing.remove(id)
                if resync.remove(id) != nil { sync(id) }
            }
            do {
                if id == pairingBox.id {
                    try await syncPairing()
                } else if let phone = phones.first(where: { $0.box.id == id }) {
                    try await syncPhone(phone)
                }
                retryDelay = 2
            } catch RemoteError.gone {
                if let phone = phones.first(where: { $0.box.id == id }) { unpair(phone) }
            } catch {
                NSLog("Clocked: remote sync failed: \(error)")
            }
        }
    }

    private func syncPhone(_ phone: Phone) async throws {
        let box = phone.box
        let contents = try await RemoteRelay.read(box)
        var applied = phone.applied
        var used = false
        for waiting in contents.commands where waiting.seq > applied {
            if let command = try? box.open(RemoteCommand.self, from: waiting.blob) {
                apply(command)
                used = true
            }
            applied = waiting.seq
        }
        if let i = phones.firstIndex(where: { $0.key == phone.key }), applied != phone.applied {
            phones[i].applied = applied
            if used { phones[i].lastUsed = Date() }
            save()
        }
        guard let phone = phones.first(where: { $0.key == phone.key }) else { return }
        // The state saying they're applied goes up before they're taken out of the box, so the
        // phone never shows a stop undone.
        try await publish(to: phone, force: contents.state == nil)
        if let last = contents.commands.last?.seq, last <= applied {
            try await RemoteRelay.ack(upTo: last, in: box)
        }
    }

    private func syncPairing() async throws {
        let box = pairingBox
        let contents = try await RemoteRelay.read(box)
        for waiting in contents.commands {
            guard let command = try? box.open(RemoteCommand.self, from: waiting.blob),
                  command.type == "pair", let key = command.key, Data(base64Encoded: key)?.count == 32,
                  !phones.contains(where: { $0.key == key })
            else { continue }
            let phone = Phone(key: key, name: command.name ?? "Phone", pairedAt: Date())
            phones.append(phone)
            save()
            try await publish(to: phone, force: true)
            open(phone.box)
            // A code pairs one phone; the next gets a new one.
            newCode()
            return
        }
        try await RemoteRelay.putState(box.seal(RemotePairingInfo(mac: macName, companies: store.companies.count)), in: box)
    }

    /// A new pairing code. Phones already paired stay paired.
    func newCode() {
        let old = pairingBox
        sockets.removeValue(forKey: old.id)?.close()
        published[old.id] = nil
        Task { try? await RemoteRelay.delete(old) }
        pairingCode = Data.random(count: 16).base64URL
        save()
        if isOn { open(pairingBox) }
    }

    func unpair(_ phone: Phone) {
        let box = phone.box
        phones.removeAll { $0.key == phone.key }
        save()
        sockets.removeValue(forKey: box.id)?.close()
        published[box.id] = nil
        Task { try? await RemoteRelay.delete(box) }
    }

    // MARK: Applying

    /// A start or stop from a phone, at the time it was tapped.
    private func apply(_ command: RemoteCommand) {
        guard let companyID = command.company.flatMap(UUID.init(uuidString:)), store.company(companyID) != nil else { return }
        let at = min(command.date ?? Date(), Date())
        switch command.type {
        case "start":
            store.start(companyID, at: at)
        case "stop":
            guard let running = store.running(for: companyID), running.start <= at else { return }
            // A stop for a session that has since ended (and another started) on the Mac is stale.
            if let session = command.session, session != running.id.uuidString { return }
            store.stop(companyID, at: at)
        default:
            break
        }
    }

    // MARK: Publishing

    private func schedulePublish() {
        guard isOn else { return }
        publishTask?.cancel()
        publishTask = Task {
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            await publishAll()
        }
    }

    private func publishAll(away: String? = nil) async {
        for phone in phones {
            try? await publish(to: phone, away: away, force: away != nil)
        }
        if away == nil, sockets[pairingBox.id] != nil {
            let box = pairingBox
            try? await RemoteRelay.putState(box.seal(RemotePairingInfo(mac: macName, companies: store.companies.count)), in: box)
        }
    }

    /// Seals the timers into the phone's box, unless it already has them.
    private func publish(to phone: Phone, away: String? = nil, force: Bool = false) async throws {
        let box = phone.box
        let state = state(for: phone, away: away)
        guard force || published[box.id] != state else { return }
        try await RemoteRelay.putState(box.seal(state), in: box)
        published[box.id] = state
    }

    func state(for phone: Phone, away: String? = nil) -> RemoteState {
        let now = Date()
        let today = store.startOfDay(now)
        let companies = store.companies.map { company in
            let running = store.running(for: company.id)
            var seconds = store.actualTotal(for: company.id, on: today)
            if let running, store.startOfDay(running.start) == today { seconds -= running.duration(now: now) }
            return RemoteState.Company(
                id: company.id.uuidString,
                name: company.name,
                color: company.colorIndex,
                today: max(0, Int(seconds)),
                running: running.map { RemoteState.Running(session: $0.id.uuidString, start: Int64($0.start.timeIntervalSince1970 * 1000)) }
            )
        }
        let day = store.calendar.dateComponents([.year, .month, .day], from: now)
        return RemoteState(
            mac: macName,
            day: String(format: "%04d-%02d-%02d", day.year ?? 0, day.month ?? 0, day.day ?? 0),
            applied: phone.applied,
            away: away,
            companies: companies
        )
    }

    private var macName: String { Self.macName }
    private static let macName = Host.current().localizedName ?? "Mac"

    // MARK: Saving

    private struct Saved: Codable {
        var phones: [Phone]
        var pairingCode: String
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileURL) else {
            // Keeps the first code, so the one in Preferences doesn't change each launch.
            save()
            return
        }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard let saved = try? decoder.decode(Saved.self, from: data) else {
            NSLog("Clocked: could not read \(fileURL.path)")
            return
        }
        phones = saved.phones
        pairingCode = saved.pairingCode
    }

    /// Only readable by you: it holds the phones' keys.
    private func save() {
        do {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
            encoder.dateEncodingStrategy = .iso8601
            try encoder.encode(Saved(phones: phones, pairingCode: pairingCode)).write(to: fileURL, options: .atomic)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        } catch {
            NSLog("Clocked: could not save \(fileURL.path): \(error)")
        }
    }
}
