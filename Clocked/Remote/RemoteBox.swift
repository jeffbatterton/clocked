import CryptoKit
import Foundation

/// A box on the relay and the key its contents are sealed with, both made from one secret: a
/// phone's key, or the pairing code. Matches openBox in remote/app.js.
struct RemoteBox {
    let id: String
    private let key: SymmetricKey

    init(secret: Data) {
        let material = SymmetricKey(data: secret)
        let idBytes = HKDF<SHA256>.deriveKey(inputKeyMaterial: material, info: Data("clocked box".utf8), outputByteCount: 16)
        id = idBytes.withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() }
        key = HKDF<SHA256>.deriveKey(inputKeyMaterial: material, info: Data("clocked key".utf8), outputByteCount: 32)
    }

    var url: URL { RemoteRelay.baseURL.appendingPathComponent("box").appendingPathComponent(id) }

    func seal(_ value: some Encodable) throws -> String {
        let sealed = try AES.GCM.seal(JSONEncoder().encode(value), using: key)
        guard let combined = sealed.combined else { throw RemoteError.badBlob }
        return combined.base64EncodedString()
    }

    func open<T: Decodable>(_ type: T.Type, from blob: String) throws -> T {
        guard let data = Data(base64Encoded: blob) else { throw RemoteError.badBlob }
        let plain = try AES.GCM.open(AES.GCM.SealedBox(combined: data), using: key)
        return try JSONDecoder().decode(type, from: plain)
    }
}

enum RemoteError: Error {
    case badBlob
    /// The box was unpaired.
    case gone
    case status(Int)
}

extension Data {
    static func random(count: Int) -> Data {
        Data((0..<count).map { _ in UInt8.random(in: .min ... .max) })
    }

    var base64URL: String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    init?(base64URL: String) {
        var text = base64URL.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        text += String(repeating: "=", count: (4 - text.count % 4) % 4)
        self.init(base64Encoded: text)
    }
}

// MARK: What goes in the boxes (as read by remote/app.js)

/// The Mac's timers, sealed into each phone's box. Times are milliseconds since 1970.
struct RemoteState: Codable, Equatable {
    struct Company: Codable, Equatable {
        var id: String
        var name: String
        var color: Int
        /// Seconds today, not counting the running timer.
        var today: Int
        var running: Running?
    }

    struct Running: Codable, Equatable {
        var session: String
        var start: Int64
    }

    var mac: String
    /// The Mac's day, yyyy-MM-dd, so the phone can tell when `today` is from yesterday.
    var day: String
    /// The last of this phone's commands the Mac has applied.
    var applied: Int
    /// "asleep" when the Mac said so on its way to sleep.
    var away: String?
    var companies: [Company]
}

/// What the phone shows before you tap Pair, sealed into the pairing code's box.
struct RemotePairingInfo: Codable {
    var mac: String
    var companies: Int
}

/// A start or stop from a phone, or a phone asking to pair.
struct RemoteCommand: Decodable {
    var type: String
    var company: String?
    /// The running session the phone saw, for a stop.
    var session: String?
    /// When it was tapped, in milliseconds since 1970.
    var at: Double?
    /// Pairing: the phone's key, base64.
    var key: String?
    var name: String?

    var date: Date? { at.map { Date(timeIntervalSince1970: $0 / 1000) } }
}
