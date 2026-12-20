package com.piliotov.partysync

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max

/**
 * Captures what other apps are playing (Android 10+ AudioPlaybackCapture), encodes it to Opus
 * and streams it to the Party Sync server. Each packet carries the server time at which every
 * phone should play it.
 */
class CaptureService : Service() {

    companion object {
        const val ACTION_STOP = "com.piliotov.partysync.STOP"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_DATA = "data"
        const val EXTRA_SERVER = "server"
        const val EXTRA_CODE = "code"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_PLAY_LOCAL = "playLocal"
        const val EXTRA_VOLUME = "volume"

        @Volatile var isRunning = false
        @Volatile var lastStatus = ""
        @Volatile var onStatus: ((String) -> Unit)? = null
        @Volatile var player: LocalPlayer? = null
    }

    private val main = Handler(Looper.getMainLooper())
    private val clock = ServerClock()
    private val http = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()

    private var ws: WebSocket? = null
    private var projection: MediaProjection? = null
    private var record: AudioRecord? = null
    private var encoder: MediaCodec? = null
    private var captureThread: Thread? = null
    private var wakeLock: PowerManager.WakeLock? = null

    @Volatile private var stopping = false
    @Volatile private var connected = false
    @Volatile private var listeners = 0

    private var server = ""
    private var roomCode = ""
    private var token = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null || intent.action == ACTION_STOP) {
            shutdown()
            return START_NOT_STICKY
        }
        if (isRunning) return START_NOT_STICKY

        server = intent.getStringExtra(EXTRA_SERVER).orEmpty().trimEnd('/')
        roomCode = intent.getStringExtra(EXTRA_CODE).orEmpty()
        token = intent.getStringExtra(EXTRA_TOKEN).orEmpty()

        // Android 14+: must be in the foreground (type mediaProjection) before using the projection.
        startForeground(1, buildNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        isRunning = true

        try {
            val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
            val data: Intent? = if (Build.VERSION.SDK_INT >= 33) {
                intent.getParcelableExtra(EXTRA_DATA, Intent::class.java)
            } else {
                @Suppress("DEPRECATION") intent.getParcelableExtra(EXTRA_DATA)
            }
            requireNotNull(data) { "screen-capture permission missing" }

            val mpm = getSystemService(MediaProjectionManager::class.java)
            val mp = mpm.getMediaProjection(resultCode, data)
                ?: throw IllegalStateException("screen-capture permission was not granted")
            mp.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    main.post { shutdown() }
                }
            }, main)
            projection = mp

            wakeLock = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PartySync:capture")
                .apply { acquire(6 * 60 * 60 * 1000L) }

            if (intent.getBooleanExtra(EXTRA_PLAY_LOCAL, true)) {
                player = LocalPlayer(clock).also { it.setVolume(intent.getFloatExtra(EXTRA_VOLUME, 1f)) }
            }

            connect()
            main.postDelayed(pinger, 4000)
            startCapture(mp)
            status("Connecting…")
        } catch (e: Exception) {
            status("Could not start: ${e.message}")
            shutdown()
        }
        return START_NOT_STICKY
    }

    // ------------------------------------------------------------------ server connection

    private fun connect() {
        if (stopping) return
        val wsUrl = server.replaceFirst(Regex("^http"), "ws") + "/ws?room=$roomCode&token=$token"
        ws = http.newWebSocket(Request.Builder().url(wsUrl).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                connected = true
                webSocket.send(
                    JSONObject().put("type", "live-start").put("title", "Live from ${Build.MODEL}").toString()
                )
                pingBurst(12)
                status(sharingText())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val msg = try { JSONObject(text) } catch (e: Exception) { return }
                when (msg.optString("type")) {
                    "pong" -> {
                        val hadOffset = clock.offsetMs != null
                        clock.onPong(msg.getDouble("t0"), msg.getDouble("t1"))
                        if (!hadOffset) sendStatus()
                    }
                    "members" -> {
                        listeners = max(0, msg.getJSONArray("list").length() - 1)
                        status(sharingText())
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                connected = false
                if (!stopping) {
                    status("Connection lost, retrying… (${t.message})")
                    main.postDelayed({ connect() }, 2000)
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                connected = false
                if (code == 4004 || code == 4010) {
                    status("The room was closed on the server.")
                    main.post { shutdown() }
                } else if (!stopping) {
                    main.postDelayed({ connect() }, 2000)
                }
            }
        })
    }

    private fun sharingText(): String {
        val who = if (listeners == 1) "1 phone" else "$listeners phones"
        return "Sharing to room $roomCode · $who listening"
    }

    private fun pingBurst(n: Int) {
        for (i in 0 until n) {
            main.postDelayed({
                ws?.send(JSONObject().put("type", "ping").put("t0", clock.localNow()).toString())
            }, i * 100L)
        }
    }

    private var pingRounds = 0
    private val pinger = object : Runnable {
        override fun run() {
            if (stopping) return
            if (connected) {
                pingBurst(4)
                if (++pingRounds % 3 == 0) sendStatus()
            }
            main.postDelayed(this, 4000)
        }
    }

    private fun sendStatus() {
        val msg = JSONObject().put("type", "status").put("ready", clock.offsetMs != null)
        clock.bestRtt?.let { msg.put("rtt", it) }
        ws?.send(msg.toString())
    }

    private fun sendAudio(bytes: ByteArray) {
        val s = ws ?: return
        if (!connected || s.queueSize() > 256 * 1024) return // network too slow: drop rather than lag
        s.send(bytes.toByteString())
    }

    // ------------------------------------------------------------------ capture + encode

    @SuppressLint("MissingPermission") // RECORD_AUDIO is checked in MainActivity before starting
    private fun startCapture(mp: MediaProjection) {
        val config = AudioPlaybackCaptureConfiguration.Builder(mp)
            .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
            .addMatchingUsage(AudioAttributes.USAGE_GAME)
            .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
            .build()
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
            .build()
        val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        val rec = AudioRecord.Builder()
            .setAudioFormat(format)
            .setBufferSizeInBytes(max(minBuf, FRAME_BYTES * 10))
            .setAudioPlaybackCaptureConfig(config)
            .build()

        val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
        val encFormat = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, SAMPLE_RATE, 2).apply {
            setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, FRAME_BYTES * 4)
        }
        enc.configure(encFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        enc.start()

        record = rec
        encoder = enc
        rec.startRecording()
        captureThread = Thread({ captureLoop(rec, enc) }, "capture").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
    }

    private fun captureLoop(rec: AudioRecord, enc: MediaCodec) {
        val frame = ByteArray(FRAME_BYTES)
        val ts = AudioTimestamp()
        val info = MediaCodec.BufferInfo()
        var total = 0L          // frames captured so far
        var anchorFrame = -1L   // timeline: frame anchorFrame is heard at server time anchorTime
        var anchorTime = 0.0

        try {
            while (!stopping) {
                var got = 0
                while (got < FRAME_BYTES && !stopping) {
                    val n = rec.read(frame, got, FRAME_BYTES - got)
                    if (n < 0) throw IllegalStateException("audio capture error $n")
                    got += n
                }
                if (stopping) break

                val off = clock.offsetMs
                if (off != null) {
                    // Local time at which the first frame of this chunk was captured.
                    val captured = if (rec.getTimestamp(ts, AudioTimestamp.TIMEBASE_MONOTONIC) == AudioRecord.SUCCESS) {
                        ts.nanoTime / 1e6 + (total - ts.framePosition) * 1000.0 / SAMPLE_RATE
                    } else {
                        clock.localNow() - FRAMES_PER_CHUNK * 1000.0 / SAMPLE_RATE
                    }
                    val ideal = captured + off + DELAY_MS
                    val predicted = anchorTime + (total - anchorFrame) * 1000.0 / SAMPLE_RATE
                    // Keep a smooth timeline; re-anchor only if clocks drifted > 40 ms.
                    if (anchorFrame < 0 || abs(predicted - ideal) > 40) {
                        anchorFrame = total
                        anchorTime = ideal
                    }
                    player?.enqueue(anchorTime + (total - anchorFrame) * 1000.0 / SAMPLE_RATE, frame.copyOf())

                    // Encode this chunk to Opus.
                    val inIdx = enc.dequeueInputBuffer(20_000)
                    if (inIdx >= 0) {
                        enc.getInputBuffer(inIdx)?.apply { clear(); put(frame) }
                        enc.queueInputBuffer(inIdx, 0, FRAME_BYTES, total * 1_000_000L / SAMPLE_RATE, 0)
                    }
                    while (true) {
                        val outIdx = enc.dequeueOutputBuffer(info, 0)
                        if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
                        if (outIdx < 0) break
                        val out = enc.getOutputBuffer(outIdx)
                        val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        if (out != null && info.size > 0 && !isConfig) {
                            val pktFrame = info.presentationTimeUs * SAMPLE_RATE / 1_000_000L
                            val playAt = anchorTime + (pktFrame - anchorFrame) * 1000.0 / SAMPLE_RATE
                            // Packet: [1][float64 play time, big-endian][opus frame]
                            val packet = ByteBuffer.allocate(9 + info.size)
                            packet.put(1.toByte())
                            packet.putDouble(playAt)
                            out.position(info.offset)
                            out.limit(info.offset + info.size)
                            packet.put(out)
                            sendAudio(packet.array())
                        }
                        enc.releaseOutputBuffer(outIdx, false)
                    }
                }
                total += FRAMES_PER_CHUNK
            }
        } catch (e: Exception) {
            if (!stopping) {
                status("Capture stopped: ${e.message}")
                main.post { shutdown() }
            }
        }
    }

    // ------------------------------------------------------------------ lifecycle

    private fun shutdown() {
        if (stopping) return
        stopping = true
        main.removeCallbacksAndMessages(null)
        try {
            ws?.send(JSONObject().put("type", "live-stop").toString())
            ws?.close(1000, "stopped")
        } catch (_: Exception) {}
        captureThread?.join(500)
        try { record?.stop() } catch (_: Exception) {}
        record?.release()
        try { encoder?.stop() } catch (_: Exception) {}
        try { encoder?.release() } catch (_: Exception) {}
        player?.release()
        player = null
        try { projection?.stop() } catch (_: Exception) {}
        wakeLock?.let { if (it.isHeld) it.release() }
        isRunning = false
        // Keep an error message visible; otherwise just say we stopped.
        val isError = lastStatus.startsWith("Could not") || lastStatus.startsWith("Capture stopped")
        status(if (isError) lastStatus else "Stopped")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        shutdown()
        super.onDestroy()
    }

    private fun status(text: String) {
        lastStatus = text
        main.post { onStatus?.invoke(text) }
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel("capture", "Audio sharing", NotificationManager.IMPORTANCE_LOW)
        )
        val stop = PendingIntent.getService(
            this, 0, Intent(this, CaptureService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE
        )
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, "capture")
            .setSmallIcon(android.R.drawable.ic_lock_silent_mode_off)
            .setContentTitle("Party Sync is sharing audio")
            .setContentText("Room $roomCode")
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(this, android.R.drawable.ic_media_pause), "Stop", stop
                ).build()
            )
            .build()
    }
}
