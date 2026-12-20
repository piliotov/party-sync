import AVFoundation
import CoreMedia
import Foundation
import UIKit

/// Encodes the broadcast audio to Opus and streams it to the server.
/// Packet format (same as the Android app): [1][float64 big-endian server play time][Opus frame].
final class LiveStreamer {
    static let delayMs = 1200.0

    var onFatal: ((String) -> Void)?

    private let queue = DispatchQueue(label: "partysync.stream", qos: .userInteractive)
    private let server: String
    private let session = URLSession(configuration: .default)
    private let clock = ServerClock()
    private var socket: URLSessionWebSocketTask?
    private var encoder: OpusPacketEncoder?
    private var pingTimer: DispatchSourceTimer?
    private var roomCode = ""
    private var token = ""
    private var stopped = false
    private var inFlight = 0
    private var sentReady = false

    // Timeline: 48 kHz frame `anchorFrame` must be heard at server time `anchorTime`.
    private var framesQueued: Int64 = 0
    private var packetIndex: Int64 = 0
    private var anchorFrame: Int64 = -1
    private var anchorTime = 0.0

    init() {
        let url = Bundle.main.object(forInfoDictionaryKey: "PSServerURL") as? String ?? "https://party-sync-79ng.onrender.com"
        server = url.hasSuffix("/") ? String(url.dropLast()) : url
    }

    // MARK: - Start / stop

    func start() {
        do {
            encoder = try OpusPacketEncoder()
        } catch {
            onFatal?("Opus encoding is not available on this iPhone (\(error.localizedDescription)).")
            return
        }
        // Ask the server which room the app created on this device.
        let key = UIDevice.current.identifierForVendor?.uuidString ?? ""
        guard let url = URL(string: "\(server)/api/host-session") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.timeoutInterval = 90
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["deviceKey": key])
        session.dataTask(with: req) { [weak self] data, response, error in
            guard let self else { return }
            guard error == nil,
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let code = json["code"] as? String,
                  let token = json["hostToken"] as? String
            else {
                self.onFatal?("No room found. Open Party Sync, tap Create room, then start sharing again.")
                return
            }
            self.queue.async {
                self.roomCode = code
                self.token = token
                self.connect()
                self.startPinging()
            }
        }.resume()
    }

    func stop() {
        queue.sync {
            stopped = true
            pingTimer?.cancel()
            sendJSON(["type": "live-stop"])
            socket?.cancel(with: .goingAway, reason: nil)
            socket = nil
        }
    }

    // MARK: - Audio

    /// Called on ReplayKit's thread. Copies the audio right away, then works on our queue.
    func append(_ sampleBuffer: CMSampleBuffer) {
        guard let pcm = Self.pcmBuffer(from: sampleBuffer) else { return }
        let now = clock.localNow()
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        var captured = pts.isValid ? pts.seconds * 1000 : now
        if abs(captured - now) > 2000 { captured = now } // timestamp on an unexpected clock: use arrival time
        queue.async { [weak self] in
            self?.process(pcm, captured: captured)
        }
    }

    private func process(_ pcm: AVAudioPCMBuffer, captured: Double) {
        guard !stopped, let encoder, socket != nil, let offset = clock.offsetMs else { return }

        // Keep a smooth timeline; re-anchor only after a gap or > 40 ms of drift.
        let ideal = captured + offset + Self.delayMs
        let predicted = anchorTime + Double(framesQueued - anchorFrame) * 1000 / 48_000
        if anchorFrame < 0 || abs(predicted - ideal) > 40 {
            anchorFrame = framesQueued
            anchorTime = ideal
        }

        do {
            framesQueued += Int64(try encoder.append(pcm))
            for packet in try encoder.drainPackets() {
                let playAt = anchorTime + Double(packetIndex * Int64(OpusPacketEncoder.frameCount) - anchorFrame) * 1000 / 48_000
                packetIndex += 1
                send(packet, playAt: playAt)
            }
        } catch {
            // Skip this buffer; the next one usually works.
        }
    }

    private static func pcmBuffer(from sampleBuffer: CMSampleBuffer) -> AVAudioPCMBuffer? {
        guard let description = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPointer = CMAudioFormatDescriptionGetStreamBasicDescription(description)
        else { return nil }
        var asbd = asbdPointer.pointee
        guard let format = AVAudioFormat(streamDescription: &asbd) else { return nil }
        let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sampleBuffer))
        guard frames > 0, let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
        pcm.frameLength = frames
        let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: Int32(frames), into: pcm.mutableAudioBufferList
        )
        return status == noErr ? pcm : nil
    }

    private func send(_ packet: Data, playAt: Double) {
        guard let socket, inFlight < 100 else { return } // network too slow: drop rather than lag
        var data = Data(capacity: 9 + packet.count)
        data.append(1)
        withUnsafeBytes(of: playAt.bitPattern.bigEndian) { data.append(contentsOf: $0) }
        data.append(packet)
        inFlight += 1
        socket.send(.data(data)) { [weak self] _ in
            self?.queue.async { self?.inFlight -= 1 }
        }
    }

    // MARK: - Server connection

    private func connect() {
        guard !stopped, var components = URLComponents(string: server) else { return }
        components.scheme = components.scheme == "https" ? "wss" : "ws"
        components.path = "/ws"
        components.queryItems = [
            URLQueryItem(name: "room", value: roomCode),
            URLQueryItem(name: "token", value: token),
        ]
        guard let url = components.url else { return }
        let task = session.webSocketTask(with: url)
        socket = task
        task.resume()
        sendJSON(["type": "live-start", "title": "Live from iPhone"])
        pingBurst(12)
        receive(task)
    }

    private func receive(_ task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            self.queue.async {
                guard task === self.socket else { return }
                switch result {
                case .success(let message):
                    if case .string(let text) = message { self.handle(text) }
                    self.receive(task)
                case .failure:
                    self.socket = nil
                    if !self.stopped {
                        self.queue.asyncAfter(deadline: .now() + 2) { self.connect() }
                    }
                }
            }
        }
    }

    private func handle(_ text: String) {
        guard let data = text.data(using: .utf8),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = json["type"] as? String
        else { return }
        if type == "pong", let t0 = json["t0"] as? Double, let t1 = json["t1"] as? Double {
            clock.onPong(t0: t0, t1: t1)
            if !sentReady {
                sentReady = true
                sendStatus()
            }
        }
    }

    private func startPinging() {
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 4, repeating: 4)
        var rounds = 0
        timer.setEventHandler { [weak self] in
            guard let self, self.socket != nil else { return }
            self.pingBurst(4)
            rounds += 1
            if rounds % 3 == 0 { self.sendStatus() }
        }
        timer.resume()
        pingTimer = timer
    }

    private func pingBurst(_ count: Int) {
        for i in 0..<count {
            queue.asyncAfter(deadline: .now() + .milliseconds(i * 100)) { [weak self] in
                guard let self else { return }
                self.sendJSON(["type": "ping", "t0": self.clock.localNow()])
            }
        }
    }

    private func sendStatus() {
        var message: [String: Any] = ["type": "status", "ready": clock.offsetMs != nil]
        if let rtt = clock.bestRtt { message["rtt"] = rtt }
        sendJSON(message)
    }

    private func sendJSON(_ object: [String: Any]) {
        guard let socket,
              let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8)
        else { return }
        socket.send(.string(text)) { _ in }
    }
}
