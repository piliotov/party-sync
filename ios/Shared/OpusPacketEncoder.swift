import AVFoundation

/// Takes PCM audio in any format, resamples it to 48 kHz stereo and encodes 20 ms Opus
/// packets with Apple's built-in encoder (AudioToolbox). No third-party libraries.
final class OpusPacketEncoder {
    static let frameCount = 960 // 20 ms at 48 kHz

    let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 2, interleaved: false)!
    private let opusFormat: AVAudioFormat
    private let encoder: AVAudioConverter
    private var resampler: AVAudioConverter?
    private var resamplerInput: AVAudioFormat?
    private var fifo: [[Float]] = [[], []] // 48 kHz samples waiting to be encoded, per channel

    struct EncoderError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    init(bitRate: Int = 128_000) throws {
        var asbd = AudioStreamBasicDescription(
            mSampleRate: 48_000, mFormatID: kAudioFormatOpus, mFormatFlags: 0, mBytesPerPacket: 0,
            mFramesPerPacket: UInt32(Self.frameCount), mBytesPerFrame: 0, mChannelsPerFrame: 2,
            mBitsPerChannel: 0, mReserved: 0
        )
        guard let format = AVAudioFormat(streamDescription: &asbd) else { throw EncoderError("Opus format not available") }
        guard let converter = AVAudioConverter(from: pcmFormat, to: format) else { throw EncoderError("Opus encoder not available") }
        converter.bitRate = bitRate
        opusFormat = format
        encoder = converter
    }

    var pendingFrames: Int { fifo[0].count }

    /// Adds PCM audio. Returns how many 48 kHz frames were added.
    @discardableResult
    func append(_ buffer: AVAudioPCMBuffer) throws -> Int {
        let input = buffer.format
        if input == pcmFormat {
            return appendFloat(buffer)
        }
        if resampler == nil || resamplerInput != input {
            guard let r = AVAudioConverter(from: input, to: pcmFormat) else { throw EncoderError("Can't convert \(input)") }
            if input.channelCount == 1 { r.channelMap = [0, 0] } // mono -> both speakers
            resampler = r
            resamplerInput = input
        }
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 48_000 / input.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: capacity) else { return 0 }
        var fed = false
        var error: NSError?
        let status = resampler!.convert(to: out, error: &error) { _, outStatus in
            if fed {
                outStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return buffer
        }
        if status == .error { throw error ?? EncoderError("Resampling failed") }
        return appendFloat(out)
    }

    private func appendFloat(_ buffer: AVAudioPCMBuffer) -> Int {
        let n = Int(buffer.frameLength)
        guard n > 0, let data = buffer.floatChannelData else { return 0 }
        let channels = Int(buffer.format.channelCount)
        for ch in 0..<2 {
            fifo[ch].append(contentsOf: UnsafeBufferPointer(start: data[min(ch, channels - 1)], count: n))
        }
        return n
    }

    /// Encodes every complete 20 ms block that is waiting. Returns the Opus packets in order.
    func drainPackets() throws -> [Data] {
        var packets: [Data] = []
        let n = Self.frameCount
        while fifo[0].count >= n {
            guard let chunk = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(n)),
                  let dst = chunk.floatChannelData else { break }
            chunk.frameLength = AVAudioFrameCount(n)
            for ch in 0..<2 {
                fifo[ch].withUnsafeBufferPointer { src in
                    dst[ch].update(from: src.baseAddress!, count: n)
                }
                fifo[ch].removeFirst(n)
            }
            packets += try encode(chunk)
        }
        return packets
    }

    private func encode(_ chunk: AVAudioPCMBuffer) throws -> [Data] {
        let maxPacket = max(encoder.maximumOutputPacketSize, 1500)
        let out = AVAudioCompressedBuffer(format: opusFormat, packetCapacity: 4, maximumPacketSize: maxPacket)
        var fed = false
        var error: NSError?
        let status = encoder.convert(to: out, error: &error) { _, outStatus in
            if fed {
                outStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            outStatus.pointee = .haveData
            return chunk
        }
        if status == .error { throw error ?? EncoderError("Opus encoding failed") }
        var packets: [Data] = []
        guard let descriptions = out.packetDescriptions else { return packets }
        for i in 0..<Int(out.packetCount) {
            let d = descriptions[i]
            packets.append(Data(bytes: out.data.advanced(by: Int(d.mStartOffset)), count: Int(d.mDataByteSize)))
        }
        return packets
    }
}
