package com.piliotov.partysync

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTimestamp
import android.media.AudioTrack
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

const val SAMPLE_RATE = 48_000
const val FRAMES_PER_CHUNK = 960                 // 20 ms
const val FRAME_BYTES = FRAMES_PER_CHUNK * 2 * 2 // stereo, 16-bit
const val DELAY_MS = 1200.0                      // everyone plays this far behind the live source

/** Estimates (server time - local time) with NTP-style pings, same method as the web app. */
class ServerClock {
    private data class Sample(val rtt: Double, val off: Double)

    private val samples = ArrayDeque<Sample>()

    @Volatile var offsetMs: Double? = null
        private set
    @Volatile var bestRtt: Double? = null
        private set

    fun localNow(): Double = System.nanoTime() / 1_000_000.0

    @Synchronized
    fun onPong(t0: Double, t1: Double) {
        val t2 = localNow()
        val rtt = t2 - t0
        samples.addLast(Sample(rtt, t1 - (t0 + t2) / 2))
        while (samples.size > 40) samples.removeFirst()
        val best = samples.sortedBy { it.rtt }.take(5).map { it.off }.sorted()
        offsetMs = best[best.size / 2]
        bestRtt = samples.minOf { it.rtt }
    }
}

/**
 * Plays the captured audio on this phone, delayed so it lines up with the other phones.
 * Uses the ALARM channel so the original app (on the media channel, volume 0) stays silent,
 * and marks itself as not capturable so it never feeds back into the stream.
 */
class LocalPlayer(private val clock: ServerClock) {
    private val queue = LinkedBlockingQueue<Pair<Double, ByteArray>>(250)
    @Volatile private var running = true
    @Volatile var adjustMs = 0.0

    private val track: AudioTrack = run {
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_NONE)
            .build()
        val format = AudioFormat.Builder()
            .setSampleRate(SAMPLE_RATE)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
            .build()
        val minBuf = AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(format)
            .setBufferSizeInBytes(max(minBuf, FRAME_BYTES * 4))
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()
    }

    private val thread = Thread(::loop, "local-player").apply { priority = Thread.MAX_PRIORITY }

    init {
        track.play()
        thread.start()
    }

    fun setVolume(v: Float) {
        track.setVolume(v)
    }

    /** [playAtServer]: server time (ms) at which the first sample of [pcm] must be heard. */
    fun enqueue(playAtServer: Double, pcm: ByteArray) {
        queue.offer(playAtServer to pcm) // drops the chunk if we are hopelessly behind
    }

    private fun loop() {
        val ts = AudioTimestamp()
        val silence = ByteArray(FRAME_BYTES)
        var written = 0L // frames handed to the AudioTrack so far
        while (running) {
            val item = queue.poll(200, TimeUnit.MILLISECONDS) ?: continue
            val (playAt, pcm) = item
            val off = clock.offsetMs ?: continue
            val target = playAt - off + adjustMs // local ms when this chunk should be heard

            // Local time at which the next frame we write will come out of the speaker.
            val nextHeard = if (track.getTimestamp(ts)) {
                ts.nanoTime / 1e6 + (written - ts.framePosition) * 1000.0 / SAMPLE_RATE
            } else {
                clock.localNow() + (written - track.playbackHeadPosition.toLong()) * 1000.0 / SAMPLE_RATE
            }
            val diffMs = target - nextHeard

            var startByte = 0
            if (diffMs > 5) {
                // Early: pad with silence (at most 2 s).
                var frames = min((diffMs * SAMPLE_RATE / 1000).toLong(), SAMPLE_RATE * 2L)
                while (frames > 0 && running) {
                    val n = min(frames, FRAMES_PER_CHUNK.toLong()).toInt()
                    track.write(silence, 0, n * 4)
                    written += n
                    frames -= n
                }
            } else if (diffMs < -20) {
                // Late: skip the start of this chunk to catch up.
                startByte = min((-diffMs * SAMPLE_RATE / 1000).toInt(), FRAMES_PER_CHUNK) * 4
            }
            if (startByte < pcm.size) {
                val w = track.write(pcm, startByte, pcm.size - startByte)
                if (w > 0) written += w / 4
            }
        }
    }

    fun release() {
        running = false
        thread.join(500)
        try { track.stop() } catch (_: Exception) {}
        track.release()
    }
}
