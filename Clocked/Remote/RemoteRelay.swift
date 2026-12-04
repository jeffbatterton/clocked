import Foundation

/// The relay in relay/ that passes timers and commands between the Mac and the phone, and the
/// web app in remote/ that the pairing code opens.
enum RemoteRelay {
    /// CLOCKED_RELAY and CLOCKED_REMOTE_APP point at a local relay and web app for trying it out.
    static let baseURL = URL(string: ProcessInfo.processInfo.environment["CLOCKED_RELAY"] ?? "https://clocked-relay.jeffbatterton.workers.dev")!
    static let webAppURL = URL(string: ProcessInfo.processInfo.environment["CLOCKED_REMOTE_APP"] ?? "https://jeffbatterton.github.io/clocked/")!

    struct Contents: Decodable {
        struct Command: Decodable {
            var seq: Int
            var blob: String
        }

        var state: String?
        var commands: [Command]
    }

    static func read(_ box: RemoteBox) async throws -> Contents {
        let data = try await send(URLRequest(url: box.url))
        return try JSONDecoder().decode(Contents.self, from: data)
    }

    static func putState(_ blob: String, in box: RemoteBox) async throws {
        try await send(request(box.url.appendingPathComponent("state"), "PUT", ["blob": blob]))
    }

    static func ack(upTo seq: Int, in box: RemoteBox) async throws {
        try await send(request(box.url.appendingPathComponent("ack"), "POST", ["upTo": seq]))
    }

    static func delete(_ box: RemoteBox) async throws {
        var request = URLRequest(url: box.url)
        request.httpMethod = "DELETE"
        try await send(request)
    }

    private static func request(_ url: URL, _ method: String, _ body: some Encodable) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONEncoder().encode(body)
        return request
    }

    @discardableResult
    private static func send(_ request: URLRequest) async throws -> Data {
        var request = request
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 410 { throw RemoteError.gone }
        guard (200..<300).contains(status) else { throw RemoteError.status(status) }
        return data
    }
}

/// The Mac's socket to one box: while it's open the phone sees the Mac as online, and it says
/// when a command arrives.
@MainActor
final class RemoteSocket {
    private let task: URLSessionWebSocketTask
    private var pinger: Timer?
    private var closed = false
    private let onCommands: () -> Void
    private let onClose: (_ unpaired: Bool) -> Void

    init(box: RemoteBox, onCommands: @escaping () -> Void, onClose: @escaping (_ unpaired: Bool) -> Void) {
        var components = URLComponents(url: box.url.appendingPathComponent("ws"), resolvingAgainstBaseURL: false)!
        components.scheme = components.scheme == "http" ? "ws" : "wss"
        components.queryItems = [URLQueryItem(name: "role", value: "mac")]
        task = URLSession.shared.webSocketTask(with: components.url!)
        self.onCommands = onCommands
        self.onClose = onClose
        task.resume()
        receive()
        // Keeps the connection from being dropped as idle, and notices when it's gone.
        let timer = Timer(timeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.ping() }
        }
        RunLoop.main.add(timer, forMode: .common)
        pinger = timer
    }

    func close() {
        guard !closed else { return }
        closed = true
        pinger?.invalidate()
        task.cancel(with: .goingAway, reason: nil)
    }

    private func receive() {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, !self.closed else { return }
                switch result {
                case .success(.string(let text)) where text.contains("\"commands\""):
                    self.onCommands()
                    self.receive()
                case .success:
                    self.receive()
                case .failure:
                    self.finish(unpaired: self.task.closeCode.rawValue == 4410)
                }
            }
        }
    }

    private func ping() {
        task.send(.string("ping")) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor in self?.finish(unpaired: false) }
        }
    }

    private func finish(unpaired: Bool) {
        guard !closed else { return }
        close()
        onClose(unpaired)
    }
}
