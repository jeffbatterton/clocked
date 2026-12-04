import CoreImage.CIFilterBuiltins
import SwiftUI

/// Preferences' Remote section: turn it on, the code to scan to pair a phone, and the phones
/// already paired.
struct RemoteSection: View {
    @Environment(Preferences.self) private var prefs
    @Environment(Remote.self) private var remote

    var body: some View {
        Section {
            Toggle(isOn: Binding(get: { prefs.remoteEnabled }, set: { remote.setEnabled($0) })) {
                Text("Control timers from your phone")
                Text("Works while this Mac is asleep. Starts and stops are applied at the time you tapped.")
            }
        }

        if prefs.remoteEnabled {
            Section("Pair a phone") {
                HStack(alignment: .top, spacing: 18) {
                    QRCode(text: remote.pairingURL.absoluteString)
                        .frame(width: 140, height: 140)
                        .padding(8)
                        .background(.white, in: RoundedRectangle(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.grid))
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Scan with your iPhone camera")
                            .font(.system(size: 13, weight: .semibold))
                        Text("It opens Clocked Remote in Safari and pairs it with this Mac. No account or password.")
                            .foregroundStyle(.secondary)
                        Button("New Code") { remote.newCode() }
                        Text("Anyone with this code can pair a phone. It changes after each phone pairs, and making a new one doesn't unpair phones.")
                            .font(.system(size: 11))
                            .foregroundStyle(.tertiary)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.vertical, 4)
            }

            Section("Paired phones") {
                if remote.phones.isEmpty {
                    Text("No phones yet").foregroundStyle(.secondary)
                }
                ForEach(remote.phones) { phone in
                    LabeledContent {
                        Button("Unpair") { remote.unpair(phone) }
                    } label: {
                        Label {
                            Text(phone.name)
                            Text(lastUsed(phone))
                        } icon: {
                            Image(systemName: "iphone").foregroundStyle(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func lastUsed(_ phone: Remote.Phone) -> String {
        let style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        if let used = phone.lastUsed { return "Last used \(used.formatted(style))" }
        return "Paired \(phone.pairedAt.formatted(style))"
    }
}

/// A QR code, drawn with sharp edges at any size.
private struct QRCode: View {
    let text: String

    var body: some View {
        if let image = Self.image(text) {
            Image(decorative: image, scale: 1)
                .interpolation(.none)
                .resizable()
                .scaledToFit()
        }
    }

    private static func image(_ text: String) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        return CIContext().createCGImage(output, from: output.extent)
    }
}
