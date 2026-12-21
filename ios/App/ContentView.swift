import ReplayKit
import SwiftUI
import UIKit

struct ContentView: View {
    private let server: String = {
        let url = Bundle.main.object(forInfoDictionaryKey: "PSServerURL") as? String ?? "https://party-sync-79ng.onrender.com"
        return url.hasSuffix("/") ? String(url.dropLast()) : url
    }()

    @AppStorage("roomCode") private var roomCode = ""
    @State private var error = ""
    @State private var qr: UIImage?
    @State private var guests = 0
    @State private var isLive = false
    @State private var busy = false
    private let timer = Timer.publish(every: 3, on: .main, in: .common).autoconnect()

    private var joinLink: String { "\(server)/?room=\(roomCode)" }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Text("Party Sync").font(.largeTitle.bold())
                Text("Shares what this iPhone is playing (Spotify, YouTube…) with every phone in the room. Apple Music can't be shared because it's copy-protected.")
                    .foregroundStyle(.secondary)

                Button {
                    Task { await createRoom() }
                } label: {
                    Text(busy ? "Creating… (a sleeping server can take a minute)" : (roomCode.isEmpty ? "Create room" : "Start a new room"))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .disabled(busy)

                if !roomCode.isEmpty {
                    VStack(spacing: 10) {
                        Text("ROOM").font(.caption).foregroundStyle(.secondary)
                        Text(roomCode).font(.system(size: 46, weight: .bold, design: .monospaced))
                        if let qr {
                            Image(uiImage: qr)
                                .interpolation(.none)
                                .resizable()
                                .frame(width: 210, height: 210)
                                .clipShape(RoundedRectangle(cornerRadius: 12))
                        }
                        if let url = URL(string: joinLink) {
                            ShareLink(item: url) { Label("Share link", systemImage: "square.and.arrow.up") }
                        }
                    }
                    .frame(maxWidth: .infinity)

                    Divider()

                    Text("Start sharing").font(.headline)
                    HStack(spacing: 16) {
                        BroadcastButton()
                            .frame(width: 64, height: 64)
                            .background(Circle().fill(Color.accentColor.opacity(0.2)))
                        Text("Tap the button, then **Start Broadcast**. Then play music in any app.")
                            .font(.subheadline)
                    }

                    Text(statusText)
                        .foregroundStyle(isLive ? .green : .secondary)

                    Text("To stop, tap the red recording indicator at the top of the screen, or this button again. This iPhone plays the music live, about a second ahead of the other phones, so turn its volume down if that echo bothers you.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }

                if !error.isEmpty {
                    Text(error).foregroundStyle(.red)
                }
            }
            .padding()
        }
        .onReceive(timer) { _ in Task { await refresh() } }
        .task {
            if !roomCode.isEmpty {
                await loadQR()
                await refresh()
            }
        }
    }

    private var statusText: String {
        let phones = guests == 1 ? "1 phone" : "\(guests) phones"
        return isLive ? "Live · \(phones) listening" : "Not sharing yet · \(phones) joined"
    }

    private func deviceKey() -> String {
        UIDevice.current.identifierForVendor?.uuidString ?? ""
    }

    private func createRoom() async {
        busy = true
        defer { busy = false }
        do {
            guard let url = URL(string: "\(server)/api/rooms") else { return }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 90
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: ["deviceKey": deviceKey()])
            let (data, response) = try await URLSession.shared.data(for: req)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let code = json["code"] as? String
            else { throw URLError(.badServerResponse) }
            roomCode = code
            error = ""
            qr = nil
            guests = 0
            isLive = false
            await loadQR()
        } catch {
            self.error = "Could not create a room: \(error.localizedDescription)"
        }
    }

    private func loadQR() async {
        guard let text = joinLink.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
              let url = URL(string: "\(server)/api/qr?format=png&text=\(text)"),
              let result = try? await URLSession.shared.data(from: url)
        else { return }
        qr = UIImage(data: result.0)
    }

    private func refresh() async {
        guard !roomCode.isEmpty, let url = URL(string: "\(server)/api/rooms/\(roomCode)"),
              let result = try? await URLSession.shared.data(from: url)
        else { return }
        if (result.1 as? HTTPURLResponse)?.statusCode == 404 {
            roomCode = ""
            error = "That room expired. Create a new one."
            return
        }
        if let json = try? JSONSerialization.jsonObject(with: result.0) as? [String: Any] {
            guests = json["guests"] as? Int ?? 0
            isLive = json["live"] as? Bool ?? false
        }
    }
}

/// The system "start broadcast" button, preset to our broadcast extension.
struct BroadcastButton: UIViewRepresentable {
    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 64, height: 64))
        // Read the extension's real bundle ID: sideloading tools (SideStore) rename bundle IDs.
        picker.preferredExtension = Self.extensionBundleID() ?? (Bundle.main.bundleIdentifier ?? "") + ".broadcast"
        picker.showsMicrophoneButton = false
        return picker
    }

    func updateUIView(_ uiView: RPSystemBroadcastPickerView, context: Context) {}

    private static func extensionBundleID() -> String? {
        guard let plugins = Bundle.main.builtInPlugInsURL,
              let items = try? FileManager.default.contentsOfDirectory(at: plugins, includingPropertiesForKeys: nil)
        else { return nil }
        return items.lazy
            .filter { $0.pathExtension == "appex" }
            .compactMap { Bundle(url: $0)?.bundleIdentifier }
            .first
    }
}
