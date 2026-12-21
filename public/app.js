// Party Sync client.
// 1. Syncs this phone's clock to the server's clock (NTP-style pings).
// 2. Downloads and decodes the current song.
// 3. Plays it so the sound comes out of the speaker at the agreed server time.
'use strict';

const $ = (id) => document.getElementById(id);
const show = (id) => {
  for (const s of document.querySelectorAll('.screen')) s.classList.add('hidden');
  $(id).classList.remove('hidden');
};
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ------------------------------------------------------------------ state
const params = new URLSearchParams(location.search);
const roomCode = (params.get('room') || '').toUpperCase();
const hostToken = roomCode ? store.get(`ps-host-${roomCode}`) : null;

let ws = null;
let role = 'guest';
let ctx = null;
let master = null;          // master GainNode
let track = null;           // { id, name, url }
let buffer = null;          // decoded AudioBuffer for track
let loadingId = null;       // track id currently downloading
let playback = { playing: false, pos: 0 };
let voice = null;           // { src, gain, startServer, when }
let adjustMs = Number(store.get('ps-adjust') || 0);
let wakeLock = null;
let reconnectDelay = 500;

// Live mode (Android host streams whatever it is playing)
let live = null;            // { title, sampleRate, channels } or null
let decoder = null;         // OpusDecoder (WebAssembly)
let decoderLoading = false;
let liveNext = null;        // context time where the next live chunk should start
const liveSources = new Set();
let lastPacketAt = 0;

// ------------------------------------------------------------------ clock sync
// offset = serverTime - performance.now(), estimated from the pings with the
// lowest round-trip time (they have the least network noise).
const samples = [];
let offset = null;
let bestRtt = null;

function sendPing() {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t0: performance.now() }));
}

function onPong({ t0, t1 }) {
  const t2 = performance.now();
  const rtt = t2 - t0;
  samples.push({ rtt, off: t1 - (t0 + t2) / 2, at: t2 });
  while (samples.length > 40) samples.shift();
  const best = [...samples].sort((a, b) => a.rtt - b.rtt).slice(0, 5).map((s) => s.off).sort((a, b) => a - b);
  offset = best[Math.floor(best.length / 2)];
  bestRtt = Math.min(...samples.map((s) => s.rtt));
}

function pingBurst(n, gap) {
  for (let i = 0; i < n; i++) setTimeout(sendPing, i * gap);
}

const serverNow = () => performance.now() + offset;

// Context time at which a sample must be scheduled so it is HEARD at serverTime.
function ctxTimeFor(serverTime) {
  const perf = serverTime - offset;
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
    // contextTime is what the speaker is playing at performanceTime,
    // so output latency is already included.
    return ts.contextTime + (perf - ts.performanceTime) / 1000;
  }
  const latency = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
  return ctx.currentTime + (perf - performance.now()) / 1000 - latency;
}

// ------------------------------------------------------------------ audio
function setupAudio() {
  // iOS: play even with the silent switch on (Safari 17+).
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* unsupported */ }
  const AC = window.AudioContext || window.webkitAudioContext;
  ctx = new AC({ latencyHint: 'playback' });
  master = ctx.createGain();
  master.connect(ctx.destination);
  // Unlock audio on iOS: play one silent sample inside the tap handler.
  const b = ctx.createBuffer(1, 1, 22050);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start(0);
  ctx.resume();
  ctx.onstatechange = () => {
    if (ctx.state === 'running') { $('resume').classList.add('hidden'); reschedule(); }
    else if (playback.playing) $('resume').classList.remove('hidden');
  };
}

function stopVoice(fade = 0.03) {
  if (!voice) return;
  const { src, gain } = voice;
  const t = ctx.currentTime;
  try {
    gain.gain.cancelScheduledValues(t);
    gain.gain.setValueAtTime(gain.gain.value, t);
    gain.gain.linearRampToValueAtTime(0, t + fade);
    src.stop(t + fade + 0.01);
  } catch { /* already stopped */ }
  voice = null;
}

// ------------------------------------------------------------------ live mode
async function ensureDecoder() {
  if (decoder || decoderLoading) return;
  decoderLoading = true;
  try {
    const d = new window['opus-decoder'].OpusDecoder();
    await d.ready;
    decoder = d;
    sendStatus();
  } catch (e) {
    updateUi(`Live audio is not supported in this browser (${e.message}).`);
  }
  decoderLoading = false;
}

function stopLive() {
  for (const s of liveSources) { try { s.stop(); } catch { /* already stopped */ } }
  liveSources.clear();
  liveNext = null;
}

// Packet: [1 byte type = 1][float64 server time to play it][Opus frame]
function onLivePacket(data) {
  if (!live || !decoder || offset === null || !ctx || ctx.state !== 'running') return;
  const view = new DataView(data);
  if (data.byteLength < 10 || view.getUint8(0) !== 1) return;
  const playAt = view.getFloat64(1);
  let out;
  try { out = decoder.decodeFrame(new Uint8Array(data, 9)); } catch { return; }
  const n = out.samplesDecoded;
  if (!n) return;
  lastPacketAt = performance.now();

  const buf = ctx.createBuffer(out.channelData.length, n, out.sampleRate);
  out.channelData.forEach((ch, i) => buf.copyToChannel(ch.subarray(0, n), i));

  // Chain chunks back to back on the audio clock so there are no clicks.
  // Only jump to the computed time when we've drifted more than 40 ms.
  const target = ctxTimeFor(playAt + adjustMs);
  const when = liveNext !== null && Math.abs(target - liveNext) < 0.04 ? liveNext : target;
  if (when < ctx.currentTime + 0.01) { liveNext = null; return; } // arrived too late
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(master);
  src.start(when);
  liveSources.add(src);
  src.onended = () => liveSources.delete(src);
  liveNext = when + n / out.sampleRate;
}

// ------------------------------------------------------------------ share this computer's sound
// Chrome/Edge on Mac and Windows can capture system audio through screen sharing.
// We encode it to Opus with WebCodecs and send the same packets the phone apps send.
const LIVE_DELAY_MS = 1200;
let share = null; // { stream, reader, encoder } while this computer is the live source

function isComputer() {
  const ua = navigator.userAgent;
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1; // iPad pretending to be a Mac
  return !/Android|iPhone|iPad|iPod|Mobile/i.test(ua) && !touchMac;
}
function supportsComputerShare() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)
    && 'AudioEncoder' in window && 'MediaStreamTrackProcessor' in window;
}
function canShareComputer() {
  return role === 'host' && isComputer();
}

async function startComputerShare() {
  if (!supportsComputerShare()) {
    updateUi('Sharing this computer\'s sound needs Chrome or Edge.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true, // browsers only offer system audio together with a screen
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true },
      systemAudio: 'include',
      windowAudio: 'system',
      selfBrowserSurface: 'exclude',
      monitorTypeSurfaces: 'include',
    });
  } catch {
    updateUi('Sharing was cancelled.');
    return;
  }
  const track = stream.getAudioTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    updateUi('No sound was shared. Choose "Entire screen" and turn on "Also share system audio".');
    return;
  }
  startLiveFromTrack(track, stream);
}

// Also used by the automated test with a generated tone instead of a screen share.
async function startLiveFromTrack(track, stream) {
  stopVoice();
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  let anchorTs = null; // AudioData timestamp (µs) that is heard at server time anchorTime
  let anchorTime = 0;

  const encoder = new AudioEncoder({
    output: (chunk) => {
      if (anchorTs === null || !ws || ws.readyState !== 1) return;
      if (ws.bufferedAmount > 256 * 1024) return; // network too slow: drop rather than lag
      const playAt = anchorTime + (chunk.timestamp - anchorTs) / 1000;
      const buf = new ArrayBuffer(9 + chunk.byteLength);
      const view = new DataView(buf);
      view.setUint8(0, 1);
      view.setFloat64(1, playAt);
      chunk.copyTo(new Uint8Array(buf, 9));
      ws.send(buf);
    },
    error: (e) => {
      updateUi(`Audio encoder error: ${e.message}`);
      stopComputerShare();
    },
  });

  share = { stream, reader, encoder };
  track.onended = () => stopComputerShare(); // "Stop sharing" in the browser bar
  ws.send(JSON.stringify({ type: 'live-start', title: 'Live from a computer' }));
  updateUi();

  try {
    for (;;) {
      const { value: data, done } = await reader.read();
      if (done || !share) { if (data) data.close(); break; }
      if (offset === null || encoder.state === 'closed') { data.close(); continue; }
      if (encoder.state === 'unconfigured') {
        encoder.configure({
          codec: 'opus',
          sampleRate: data.sampleRate,
          numberOfChannels: Math.min(2, data.numberOfChannels),
          bitrate: 128000,
          opus: { frameDuration: 20000 }, // 20 ms packets, like the phone apps
        });
      }
      // Map the stream's timeline to server time; re-anchor only after >40 ms of drift.
      const durMs = (data.numberOfFrames / data.sampleRate) * 1000;
      const ideal = performance.now() - durMs + offset + LIVE_DELAY_MS;
      const predicted = anchorTs === null ? null : anchorTime + (data.timestamp - anchorTs) / 1000;
      if (predicted === null || Math.abs(predicted - ideal) > 40) {
        anchorTs = data.timestamp;
        anchorTime = ideal;
      }
      encoder.encode(data);
      data.close();
    }
  } catch (e) {
    if (share) updateUi(`Sharing stopped: ${e.message}`);
  }
  stopComputerShare();
}

function stopComputerShare() {
  if (!share) return;
  const { stream, reader, encoder } = share;
  share = null;
  try { reader.cancel(); } catch { /* already done */ }
  try { if (encoder.state !== 'closed') encoder.close(); } catch { /* already closed */ }
  stream.getTracks().forEach((t) => t.stop());
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'live-stop' }));
  updateUi();
}

// Start (or restart) the current song so it lines up with the server's timeline.
function reschedule() {
  liveNext = null;
  stopVoice();
  if (!ctx || ctx.state !== 'running' || !buffer || offset === null || !playback.playing) return;

  // Never schedule in the past: if we joined late, start a little ahead and
  // jump into the song at the matching position.
  const startServer = Math.max(playback.anchorTime, serverNow() + 150);
  const pos = playback.anchorPos + (startServer - playback.anchorTime) / 1000;
  if (pos >= buffer.duration) return;

  const when = ctxTimeFor(startServer + adjustMs);
  const late = Math.max(0, ctx.currentTime - when);

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  src.connect(gain).connect(master);
  const t = Math.max(when, ctx.currentTime);
  gain.gain.setValueAtTime(0, t);
  gain.gain.linearRampToValueAtTime(1, t + 0.03);
  src.start(t, pos + late);
  voice = { src, gain, startServer, when };
  src.onended = () => { if (voice && voice.src === src) { voice = null; updateUi(); } };
}

// Every second, check whether our schedule still matches the server clock
// (clocks drift, and the offset estimate improves). The measurement is a bit
// noisy, so smooth it and only restart when the error is clearly real.
let driftAvg = 0;
setInterval(() => {
  if (!voice || !ctx || offset === null) { driftAvg = 0; return; }
  const err = ctxTimeFor(voice.startServer + adjustMs) - voice.when; // seconds
  driftAvg = driftAvg * 0.6 + err * 0.4;
  if (Math.abs(driftAvg) > 0.03 || Math.abs(err) > 0.1) { driftAvg = 0; reschedule(); }
}, 1000);

async function loadTrack(t) {
  if (!t) { track = null; buffer = null; return; }
  if (track && track.id === t.id && (buffer || loadingId === t.id)) return;
  track = t;
  buffer = null;
  loadingId = t.id;
  sendStatus();
  updateUi('Downloading…');
  try {
    const res = await fetch(t.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.arrayBuffer();
    if (loadingId !== t.id) return; // a newer song arrived meanwhile
    updateUi('Decoding…');
    const decoded = await ctx.decodeAudioData(data);
    if (loadingId !== t.id) return;
    buffer = decoded;
    loadingId = null;
    sendStatus();
    reschedule();
    updateUi();
  } catch (e) {
    if (loadingId === t.id) loadingId = null;
    updateUi(`Could not load this song (${e.message}). Try MP3 or AAC.`);
  }
}

// ------------------------------------------------------------------ socket
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = new URLSearchParams({ room: roomCode });
  if (hostToken) q.set('token', hostToken);
  ws = new WebSocket(`${proto}://${location.host}/ws?${q}`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    reconnectDelay = 500;
    samples.length = 0;
    pingBurst(12, 80);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) { onLivePacket(ev.data); return; }
    const msg = JSON.parse(ev.data);
    switch (msg.type) {
      case 'welcome':
        role = msg.role;
        $('roleBadge').textContent = role === 'host' ? 'You are the host' : msg.name;
        $('hostControls').classList.toggle('hidden', role !== 'host');
        $('share').classList.remove('hidden'); // every phone can invite more phones
        break;
      case 'pong':
        onPong(msg);
        if (samples.length === 6) { sendStatus(); reschedule(); }
        break;
      case 'state':
        if (msg.live) { live = msg.live; stopVoice(); ensureDecoder(); }
        else if (live) { live = null; stopLive(); }
        playback = msg.playback;
        if (!msg.track) { track = null; buffer = null; stopVoice(); }
        else if (!track || track.id !== msg.track.id) { stopVoice(); loadTrack(msg.track); }
        reschedule();
        updateUi();
        break;
      case 'members':
        renderMembers(msg.list);
        break;
      case 'error':
        $('gateError').textContent = msg.error;
        break;
    }
  };

  ws.onclose = (ev) => {
    if (ev.code === 4004 || ev.code === 4010) {
      show('gate');
      $('gateBtn').classList.add('hidden');
      $('gateError').textContent = ev.code === 4004 ? 'This room does not exist.' : 'This room has expired.';
      stopVoice();
      return;
    }
    updateUi('Reconnecting…');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  };
}

// Keep the clock estimate fresh.
setInterval(() => pingBurst(4, 100), 5000);

function sendStatus() {
  if (ws && ws.readyState === 1) {
    const ready = (live ? !!decoder : !!buffer) && offset !== null;
    ws.send(JSON.stringify({ type: 'status', ready, rtt: bestRtt }));
  }
}

function sendCommand(type, extra = {}) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type, duration: buffer ? buffer.duration : undefined, ...extra }));
  }
}

// ------------------------------------------------------------------ UI
let statusOverride = null;

function currentPos() {
  if (!playback.playing || offset === null) return playback.pos || 0;
  return Math.max(0, playback.anchorPos + (serverNow() - playback.anchorTime) / 1000);
}

function updateUi(status) {
  if (status !== undefined) statusOverride = status;
  if (!status && (buffer || (live && decoder))) statusOverride = null;

  const st = $('status');
  st.classList.remove('ok');
  $('timeRow').classList.toggle('hidden', !!live);
  // Host controls: file player when not live; "share this computer" whenever this browser can.
  $('hostControls').classList.toggle('hidden', role !== 'host' || (!!live && !share));
  $('fileControls').classList.toggle('hidden', !!live);
  $('computerShare').classList.toggle('hidden', !canShareComputer());
  $('computerOr').classList.toggle('hidden', !!live);
  $('computerHint').classList.toggle('hidden', !!share);
  $('computerShareBtn').textContent = share ? 'Stop sharing' : "Share this computer's sound";
  $('computerShareBtn').classList.toggle('primary', !!share);

  if (live) {
    $('trackName').textContent = live.title;
    if (share) {
      const n = Math.max(0, memberCount - 1);
      st.textContent = `Sharing this computer's sound · ${n === 1 ? '1 phone' : `${n} phones`} listening`;
      st.classList.add('ok');
      return;
    }
    if (statusOverride) st.textContent = statusOverride;
    else if (!decoder) st.textContent = 'Loading…';
    else if (performance.now() - lastPacketAt < 1500) { st.textContent = 'Live · playing in sync'; st.classList.add('ok'); }
    else st.textContent = 'Waiting for audio from the host…';
    return;
  }

  $('trackName').textContent = track ? track.name : 'Nothing loaded yet';
  if (statusOverride) st.textContent = statusOverride;
  else if (!track) st.textContent = role === 'host' ? 'Choose a song to start.' : 'Waiting for the host…';
  else if (!buffer) st.textContent = 'Loading…';
  else if (playback.playing) {
    const waitMs = playback.anchorTime - serverNow();
    st.textContent = waitMs > 0 ? 'Starting…' : 'Playing in sync';
    st.classList.add('ok');
  } else st.textContent = 'Ready';

  const dur = buffer ? buffer.duration : 0;
  $('durText').textContent = fmt(dur);
  const seek = $('seek');
  seek.max = dur || 1;
  seek.disabled = role !== 'host' || !buffer;
  $('playBtn').disabled = !buffer;
  $('playBtn').textContent = playback.playing ? 'Pause' : 'Play';
}

let seeking = false;
let lastUi = 0;
function tick(t) {
  if (t - lastUi > 250) { lastUi = t; updateUi(); } // e.g. "Starting…" -> "Playing in sync"
  const pos = currentPos();
  $('posText').textContent = fmt(pos);
  if (!seeking) $('seek').value = String(Math.min(pos, Number($('seek').max)));
  if (playback.playing && buffer && pos >= buffer.duration && role === 'host') {
    sendCommand('pause'); // song finished
    playback = { playing: false, pos: buffer.duration };
  }
  requestAnimationFrame(tick);
}

let memberCount = 0;
function renderMembers(list) {
  memberCount = list.length;
  const ul = $('members');
  ul.innerHTML = '';
  for (const m of list) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = m.name + (m.role === 'host' ? ' (host)' : '');
    const meta = document.createElement('span');
    meta.className = 'meta' + (m.ready ? ' ready' : '');
    meta.textContent = (m.ready ? 'ready' : 'loading') + (m.rtt != null ? ` · ${m.rtt} ms` : '');
    li.append(name, meta);
    ul.append(li);
  }
}

async function keepScreenOn() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* not allowed, e.g. low battery */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !ctx) return;
  keepScreenOn();
  pingBurst(6, 80);
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  setTimeout(() => {
    if (ctx.state !== 'running' && playback.playing) $('resume').classList.remove('hidden');
    else reschedule();
  }, 300);
});

// ------------------------------------------------------------------ host actions
function uploadFile(file) {
  const bar = $('uploadBar');
  bar.classList.remove('hidden');
  bar.firstElementChild.style.width = '0%';
  updateUi('Uploading…');
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', `/api/rooms/${roomCode}/track`);
  xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
  xhr.setRequestHeader('X-Host-Token', hostToken);
  xhr.setRequestHeader('X-Track-Name', encodeURIComponent(file.name.replace(/\.[^.]+$/, '')));
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) bar.firstElementChild.style.width = `${(e.loaded / e.total) * 100}%`;
  };
  xhr.onload = () => {
    bar.classList.add('hidden');
    if (xhr.status >= 300) {
      let err = `Upload failed (${xhr.status})`;
      try { err = JSON.parse(xhr.responseText).error || err; } catch { /* not JSON */ }
      updateUi(err);
    }
  };
  xhr.onerror = () => { bar.classList.add('hidden'); updateUi('Upload failed. Check your connection.'); };
  xhr.send(file);
}

// ------------------------------------------------------------------ wiring
function enterRoom() {
  document.querySelectorAll('.code-text').forEach((el) => { el.textContent = roomCode; });
  const link = `${location.origin}/?room=${roomCode}`;
  $('qr').src = `/api/qr?text=${encodeURIComponent(link)}`;
  $('shareBtn').onclick = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: 'Party Sync', text: `Join room ${roomCode}`, url: link }); } catch { /* cancelled */ }
    } else {
      try { await navigator.clipboard.writeText(link); $('shareBtn').textContent = 'Link copied'; } catch { prompt('Copy this link', link); }
    }
  };

  $('adjust').value = String(adjustMs);
  $('adjustText').textContent = `${adjustMs > 0 ? '+' : ''}${adjustMs} ms`;
  $('adjust').oninput = (e) => {
    adjustMs = Number(e.target.value);
    $('adjustText').textContent = `${adjustMs > 0 ? '+' : ''}${adjustMs} ms`;
    store.set('ps-adjust', String(adjustMs));
  };
  $('adjust').onchange = () => reschedule();

  $('fileInput').onchange = (e) => {
    const f = e.target.files[0];
    if (f) uploadFile(f);
    e.target.value = '';
  };
  $('playBtn').onclick = () => {
    if (playback.playing) sendCommand('pause');
    else {
      const atEnd = buffer && (playback.pos || 0) >= buffer.duration - 0.25;
      sendCommand('play', atEnd ? { pos: 0 } : {});
    }
  };
  const seek = $('seek');
  seek.oninput = () => { seeking = true; $('posText').textContent = fmt(Number(seek.value)); };
  seek.onchange = () => { seeking = false; sendCommand('seek', { pos: Number(seek.value) }); };

  $('resumeBtn').onclick = () => { ctx.resume(); };
  $('computerShareBtn').onclick = () => (share ? stopComputerShare() : startComputerShare());

  show('gate');
  $('gateBtn').onclick = () => {
    setupAudio();
    keepScreenOn();
    show('room');
    updateUi();
    connect();
    requestAnimationFrame(tick);
  };
}

function initHome() {
  show('home');
  $('hostBtn').onclick = async () => {
    $('hostBtn').disabled = true;
    try {
      const res = await fetch('/api/rooms', { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { code, hostToken: token } = await res.json();
      store.set(`ps-host-${code}`, token);
      location.href = `/?room=${code}`;
    } catch (e) {
      $('homeError').textContent = `Could not create a room (${e.message}).`;
      $('hostBtn').disabled = false;
    }
  };
  $('joinForm').onsubmit = (e) => {
    e.preventDefault();
    const code = $('codeInput').value.trim().toUpperCase();
    if (/^[A-Z0-9]{4}$/.test(code)) location.href = `/?room=${code}`;
    else $('homeError').textContent = 'Room codes have 4 characters.';
  };
}

if (roomCode) enterRoom();
else initHome();
