import ReplayKit

/// Screen-broadcast extension. iOS hands us the audio every app is playing (.audioApp);
/// we ignore the video and stream the audio to the Party Sync room.
class SampleHandler: RPBroadcastSampleHandler {
    private let streamer = LiveStreamer()

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        streamer.onFatal = { [weak self] message in
            let error = NSError(domain: "PartySync", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
            self?.finishBroadcastWithError(error)
        }
        streamer.start()
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        if sampleBufferType == .audioApp {
            streamer.append(sampleBuffer)
        }
    }

    override func broadcastFinished() {
        streamer.stop()
    }
}
