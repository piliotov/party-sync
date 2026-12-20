// CI check (runs on macOS): encode 2 s of a 440 Hz tone, given as 44.1 kHz 16-bit stereo like
// ReplayKit delivers, with OpusPacketEncoder. Writes length-prefixed packets for decode_check.mjs.
import AVFoundation

let path = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "/tmp/packets.bin"
let inputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 44_100, channels: 2, interleaved: true)!
let encoder = try OpusPacketEncoder()
var output = Data()
var packetCount = 0
var t = 0

for _ in 0..<(2 * 44_100 / 1024) {
    let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: 1024)!
    buffer.frameLength = 1024
    let samples = buffer.int16ChannelData![0]
    for i in 0..<1024 {
        let v = Int16(0.5 * 32767 * sin(2 * Double.pi * 440 * Double(t) / 44_100))
        samples[2 * i] = v
        samples[2 * i + 1] = v
        t += 1
    }
    try encoder.append(buffer)
    for packet in try encoder.drainPackets() {
        var length = UInt16(packet.count).bigEndian
        withUnsafeBytes(of: &length) { output.append(contentsOf: $0) }
        output.append(packet)
        packetCount += 1
    }
}

try output.write(to: URL(fileURLWithPath: path))
print("encoded \(packetCount) packets, \(output.count) bytes")
