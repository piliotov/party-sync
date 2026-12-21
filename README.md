# Party Sync

Turn every phone in the room into one speaker. One phone hosts, the others scan a QR code and join from the browser. Android and iPhone both work, and nobody installs anything.

## How it works

- The **server clock** is the reference. Every phone (host included) estimates its offset to the server with NTP-style pings and keeps the lowest-latency samples.
- The host uploads a song. Every phone downloads it and decodes it with the Web Audio API.
- When the host presses Play, the server picks a start time about 1.2 s in the future. Each phone schedules the song so it is *heard* at that moment, using `AudioContext.getOutputTimestamp()` to account for output latency.
- Every second each phone re-checks its schedule against the server clock and restarts with a short crossfade if it has drifted more than ~30 ms.
- Late joiners jump straight into the song at the right position.
- Each phone has a manual timing slider for things no browser reports, like Bluetooth speaker delay.

## Live mode: share what an Android phone is playing

Browsers can't capture other apps' audio, so the Android host is a small native app (`android/`):

- It captures what's playing (Android 10+ `AudioPlaybackCapture`, needs the screen-capture consent screen), encodes 20 ms Opus frames with `MediaCodec` and sends them over the WebSocket as `[1][float64 server play time][opus]`.
- The server relays the packets to every other phone. Browsers decode them with `opus-decoder` (WebAssembly) and chain them back to back on the Web Audio clock.
- Everything plays ~1.2 s behind the live source. Set the Android **media** volume to 0 (capture is unaffected); the app plays its own synced copy on the **alarm** channel and excludes it from capture.
- Works with apps that allow capture (Spotify, YouTube, YouTube Music, …). Some apps (Netflix, SoundCloud) block it.

**Get the APK:** every push to `android/` builds it with GitHub Actions and attaches `PartySync.apk` to the [android-latest release](../../releases/tag/android-latest). The build result is also written to the `ci-logs` branch.

## Host from a computer (Mac or Windows)

In Chrome or Edge, host a party and press **Share this computer's sound**. Pick *Entire screen* and turn on
*Also share system audio*. The browser captures the system audio (`getDisplayMedia`), encodes 20 ms Opus
frames with WebCodecs (`AudioEncoder`) and sends the same packets as the phone apps. Computers can also join
any room as a speaker from any browser.

## Run locally

```bash
npm install
npm run dev        # http://localhost:3000
```

To test with real phones, open `http://<your-laptop-ip>:3000` on phones in the same Wi-Fi.
Note: iPhones need HTTPS for the screen wake lock, so test that part on the deployed version.

## Deploy (Render, free)

1. On render.com: **New → Blueprint**, pick this repo. `render.yaml` sets everything up.
2. Free services sleep after 15 minutes without traffic and take about a minute to wake up. Open the site a minute before the party.

## Layout

```
server/index.js    Express + ws: rooms, clock sync, track upload/download, playback commands
public/index.html  Home, join and room screens
public/app.js      Clock sync, download/decode, scheduled playback, drift correction, UI
public/style.css   Styles
```

## WebSocket protocol

| Message | Direction | Meaning |
|---|---|---|
| `ping {t0}` / `pong {t0, t1}` | client ↔ server | Clock sync |
| `state {track, playback}` | server → all | Current song and timeline (`playing, anchorTime, anchorPos` or `pos`) |
| `members {list}` | server → all | Who is in the room and who is ready |
| `status {ready, rtt}` | client → server | Song decoded and clock synced |
| `play {pos?}`, `pause`, `seek {pos}` | host → server | Playback control |

## Limits and next ideas

- Songs are kept in server memory (max 40 MB each) and vanish when the room expires or the server restarts.
- iPhone: the screen must stay on (the app requests a wake lock), and silent mode is bypassed only on Safari 17+.
- Ideas: playlist/queue, WebRTC peer-to-peer file transfer, a microphone-based auto-calibration for the timing slider.
