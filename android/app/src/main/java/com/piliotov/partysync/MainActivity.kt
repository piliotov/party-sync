package com.piliotov.partysync

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.media.AudioManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.Switch
import android.widget.TextView
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class MainActivity : Activity() {

    companion object {
        private const val REQ_PERMS = 1
        private const val REQ_CAPTURE = 2
        private const val DEFAULT_SERVER = "https://party-sync-79ng.onrender.com"
    }

    private val prefs by lazy { getSharedPreferences("partysync", MODE_PRIVATE) }
    // Long timeout: a sleeping Render free server takes about a minute to wake up.
    private val http = OkHttpClient.Builder().readTimeout(90, TimeUnit.SECONDS).build()

    private lateinit var serverInput: EditText
    private lateinit var playLocal: Switch
    private lateinit var volume: SeekBar
    private lateinit var startBtn: Button
    private lateinit var statusView: TextView
    private lateinit var roomBox: LinearLayout
    private lateinit var codeView: TextView
    private lateinit var qrView: ImageView
    private lateinit var warnView: TextView

    private var server = ""
    private var roomCode = ""
    private var hostToken = ""

    // ------------------------------------------------------------------ UI

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dp = resources.displayMetrics.density
        fun px(v: Int) = (v * dp).toInt()
        val fg = Color.parseColor("#EEF0F4")
        val muted = Color.parseColor("#8B92A1")

        fun label(text: String, size: Float = 14f, color: Int = muted) = TextView(this).apply {
            this.text = text
            textSize = size
            setTextColor(color)
            setPadding(0, px(14), 0, px(4))
        }

        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(20), px(36), px(20), px(28))
        }

        col.addView(label("Party Sync", 28f, fg).apply { typeface = Typeface.DEFAULT_BOLD })
        col.addView(label("Shares whatever this phone is playing (Spotify, YouTube…) with every phone in the room."))

        col.addView(label("Server"))
        serverInput = EditText(this).apply {
            setText(prefs.getString("server", DEFAULT_SERVER))
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            setTextColor(fg)
        }
        col.addView(serverInput)

        playLocal = Switch(this).apply {
            text = "Play on this phone too"
            setTextColor(fg)
            isChecked = prefs.getBoolean("playLocal", true)
            setPadding(0, px(14), 0, px(4))
            setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean("playLocal", on).apply() }
        }
        col.addView(playLocal)

        col.addView(label("This phone's volume (alarm channel)"))
        volume = SeekBar(this).apply {
            max = 100
            progress = prefs.getInt("volume", 100)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(s: SeekBar, p: Int, fromUser: Boolean) {
                    CaptureService.player?.setVolume(p / 100f)
                    prefs.edit().putInt("volume", p).apply()
                }
                override fun onStartTrackingTouch(s: SeekBar) {}
                override fun onStopTrackingTouch(s: SeekBar) {}
            })
        }
        col.addView(volume)

        col.addView(label(
            "Before you start: turn this phone's MEDIA volume to 0. The original app goes quiet, " +
                "but sharing is not affected. This phone then plays the synced copy on the ALARM volume."
        ))
        warnView = label("", 14f, Color.parseColor("#FF6B6B"))
        col.addView(warnView)

        startBtn = Button(this).apply {
            textSize = 18f
            setOnClickListener { if (CaptureService.isRunning) stopSharing() else startSharing() }
        }
        col.addView(startBtn, LinearLayout.LayoutParams(-1, -2).apply { topMargin = px(12) })

        statusView = label("", 16f, fg)
        col.addView(statusView)

        roomBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
        }
        codeView = TextView(this).apply {
            textSize = 40f
            typeface = Typeface.MONOSPACE
            setTextColor(fg)
            gravity = Gravity.CENTER
            letterSpacing = 0.2f
        }
        roomBox.addView(label("Room code"))
        roomBox.addView(codeView)
        qrView = ImageView(this).apply { setBackgroundColor(Color.WHITE) }
        roomBox.addView(qrView, LinearLayout.LayoutParams(px(220), px(220)).apply { topMargin = px(8) })
        roomBox.addView(Button(this).apply {
            text = "Share link"
            setOnClickListener { shareLink() }
        }, LinearLayout.LayoutParams(-2, -2).apply { topMargin = px(8) })
        col.addView(roomBox)

        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#0F1115"))
            addView(col)
        })

        server = prefs.getString("server", DEFAULT_SERVER)!!
        roomCode = prefs.getString("roomCode", "")!!
        if (CaptureService.isRunning && roomCode.isNotEmpty()) showRoom()
    }

    override fun onResume() {
        super.onResume()
        CaptureService.onStatus = { text -> statusView.text = text; refresh() }
        statusView.text = CaptureService.lastStatus
        refresh()
    }

    override fun onPause() {
        CaptureService.onStatus = null
        super.onPause()
    }

    private fun refresh() {
        startBtn.text = if (CaptureService.isRunning) "Stop sharing" else "Start sharing"
        val am = getSystemService(AudioManager::class.java)
        warnView.text = buildString {
            if (playLocal.isChecked && am.getStreamVolume(AudioManager.STREAM_ALARM) == 0) {
                append("Your alarm volume is 0, so this phone won't play anything. ")
            }
            if (am.getStreamVolume(AudioManager.STREAM_MUSIC) > 0 && playLocal.isChecked) {
                append("Media volume is not 0: you'll hear the original too, slightly ahead.")
            }
        }
        warnView.visibility = if (warnView.text.isEmpty()) View.GONE else View.VISIBLE
    }

    // ------------------------------------------------------------------ flow

    private fun startSharing() {
        val needed = mutableListOf(Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) needed += Manifest.permission.POST_NOTIFICATIONS
        val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) createRoom() else requestPermissions(missing.toTypedArray(), REQ_PERMS)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_PERMS) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            createRoom()
        } else {
            statusView.text = "Party Sync needs the audio permission to share what's playing."
        }
    }

    private fun createRoom() {
        server = serverInput.text.toString().trim().trimEnd('/')
        prefs.edit().putString("server", server).apply()
        statusView.text = "Creating a room… (a sleeping server can take up to a minute)"
        startBtn.isEnabled = false
        thread {
            try {
                val req = Request.Builder().url("$server/api/rooms").post(ByteArray(0).toRequestBody(null)).build()
                http.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) throw IOException("HTTP ${res.code}")
                    val j = JSONObject(res.body?.string().orEmpty())
                    roomCode = j.getString("code")
                    hostToken = j.getString("hostToken")
                }
                prefs.edit().putString("roomCode", roomCode).apply()
                runOnUiThread {
                    startBtn.isEnabled = true
                    showRoom()
                    statusView.text = "Allow sharing on the next screen (choose \"Entire screen\" if asked)."
                    val mpm = getSystemService(MediaProjectionManager::class.java)
                    @Suppress("DEPRECATION")
                    startActivityForResult(mpm.createScreenCaptureIntent(), REQ_CAPTURE)
                }
            } catch (e: Exception) {
                runOnUiThread {
                    startBtn.isEnabled = true
                    statusView.text = "Could not reach the server (${e.message}). Check the address and try again."
                }
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_CAPTURE) return
        if (resultCode != RESULT_OK || data == null) {
            statusView.text = "Sharing was not allowed. Tap Start sharing to try again."
            return
        }
        val i = Intent(this, CaptureService::class.java)
            .putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode)
            .putExtra(CaptureService.EXTRA_DATA, data)
            .putExtra(CaptureService.EXTRA_SERVER, server)
            .putExtra(CaptureService.EXTRA_CODE, roomCode)
            .putExtra(CaptureService.EXTRA_TOKEN, hostToken)
            .putExtra(CaptureService.EXTRA_PLAY_LOCAL, playLocal.isChecked)
            .putExtra(CaptureService.EXTRA_VOLUME, volume.progress / 100f)
        startForegroundService(i)
        statusView.text = "Starting…"
        startBtn.postDelayed({ refresh() }, 500)
    }

    private fun stopSharing() {
        startService(Intent(this, CaptureService::class.java).setAction(CaptureService.ACTION_STOP))
        startBtn.postDelayed({ refresh() }, 500)
    }

    private fun joinLink() = "$server/?room=$roomCode"

    private fun showRoom() {
        roomBox.visibility = View.VISIBLE
        codeView.text = roomCode
        val qrUrl = "$server/api/qr?format=png&text=" + URLEncoder.encode(joinLink(), "UTF-8")
        thread {
            val bmp: Bitmap? = try {
                URL(qrUrl).openStream().use { BitmapFactory.decodeStream(it) }
            } catch (e: Exception) { null }
            runOnUiThread { if (bmp != null) qrView.setImageBitmap(bmp) }
        }
    }

    private fun shareLink() {
        val send = Intent(Intent.ACTION_SEND)
            .setType("text/plain")
            .putExtra(Intent.EXTRA_TEXT, "Join my Party Sync room: ${joinLink()}")
        startActivity(Intent.createChooser(send, "Share room link"))
    }
}
