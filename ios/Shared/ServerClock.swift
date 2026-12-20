import Foundation
import QuartzCore

/// Estimates (server time - local time) from ping/pong round trips, keeping the
/// lowest-latency samples. Same method as the web app and the Android app.
final class ServerClock {
    private var samples: [(rtt: Double, off: Double)] = []
    private let lock = NSLock()
    private(set) var offsetMs: Double?
    private(set) var bestRtt: Double?

    /// Monotonic local time in ms (same clock as CMSampleBuffer host-time stamps).
    func localNow() -> Double { CACurrentMediaTime() * 1000 }

    func onPong(t0: Double, t1: Double) {
        lock.lock()
        defer { lock.unlock() }
        let t2 = localNow()
        samples.append((rtt: t2 - t0, off: t1 - (t0 + t2) / 2))
        if samples.count > 40 { samples.removeFirst(samples.count - 40) }
        let best = samples.sorted { $0.rtt < $1.rtt }.prefix(5).map { $0.off }.sorted()
        offsetMs = best[best.count / 2]
        bestRtt = samples.map { $0.rtt }.min()
    }
}
