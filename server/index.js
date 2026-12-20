// Party Sync server: rooms, clock sync, track storage and playback commands.
// The server clock is the single source of truth. Every phone (host included)
// syncs to it and plays each track at an agreed server time.

const http = require('http');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const LEAD_MS = 1200;                       // how far ahead "play" is scheduled
const MAX_TRACK_BYTES = 40 * 1024 * 1024;   // per upload
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;  // all rooms together (Render free has 512 MB RAM)
const ROOM_IDLE_MS = 30 * 60 * 1000;        // drop rooms nobody is connected to
const ROOM_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const now = () => performance.timeOrigin + performance.now(); // epoch ms, sub-ms precision

/** @type {Map<string, Room>} */
const rooms = new Map();

function makeCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code)) return code;
  }
}

function createRoom() {
  const room = {
    code: makeCode(),
    hostToken: crypto.randomBytes(16).toString('hex'),
    createdAt: Date.now(),
    lastActive: Date.now(),
    clients: new Set(),
    nextName: 1,
    track: null,    // { id, name, type, data: Buffer }
    playback: { playing: false, pos: 0 }, // or { playing: true, anchorTime, anchorPos }
    live: null,     // { title, sampleRate, channels } while the Android host streams live audio
  };
  rooms.set(room.code, room);
  return room;
}

function totalStoredBytes() {
  let sum = 0;
  for (const r of rooms.values()) if (r.track) sum += r.track.data.length;
  return sum;
}

function currentPos(room) {
  const p = room.playback;
  if (!p.playing) return p.pos;
  return Math.max(0, p.anchorPos + (now() - p.anchorTime) / 1000);
}

function publicTrack(room) {
  if (!room.track) return null;
  const { id, name } = room.track;
  return { id, name, url: `/api/rooms/${room.code}/track/${id}` };
}

function stateMessage(room) {
  return JSON.stringify({ type: 'state', track: publicTrack(room), playback: room.playback, live: room.live });
}

function membersMessage(room) {
  const list = [...room.clients].map((c) => ({
    id: c.id, name: c.name, role: c.role, ready: c.ready, rtt: c.rtt,
  }));
  return JSON.stringify({ type: 'members', list });
}

function broadcast(room, msg) {
  for (const c of room.clients) if (c.ws.readyState === 1) c.ws.send(msg);
}

// ---------------------------------------------------------------- HTTP
const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '5m' }));
// Opus decoder (WebAssembly) for live mode, served from node_modules.
app.use('/vendor', express.static(path.join(__dirname, '..', 'node_modules', 'opus-decoder', 'dist'), { maxAge: '1d' }));

app.get('/healthz', (_req, res) => res.send('ok'));

// The iPhone app and its screen-broadcast extension can't share storage on a free Apple
// account, but they share identifierForVendor. The app creates a room with that key and
// the extension later claims the same room's host token with it.
const deviceRooms = new Map(); // sha256(deviceKey) -> room code
const hashKey = (k) => crypto.createHash('sha256').update(k).digest('hex');
const deviceKeyFrom = (req) => {
  const k = req.body && req.body.deviceKey;
  return typeof k === 'string' && k.length >= 16 && k.length <= 100 ? hashKey(k) : null;
};

app.post('/api/rooms', express.json({ limit: '2kb' }), (req, res) => {
  const room = createRoom();
  const key = deviceKeyFrom(req);
  if (key) deviceRooms.set(key, room.code);
  res.json({ code: room.code, hostToken: room.hostToken });
});

app.post('/api/host-session', express.json({ limit: '2kb' }), (req, res) => {
  const key = deviceKeyFrom(req);
  const code = key && deviceRooms.get(key);
  const room = code && rooms.get(code);
  if (!room) {
    if (key) deviceRooms.delete(key);
    return res.status(404).json({ error: 'No room for this device. Create one in the app first.' });
  }
  res.json({ code: room.code, hostToken: room.hostToken });
});

app.get('/api/rooms/:code', (req, res) => {
  const room = rooms.get(req.params.code.toUpperCase());
  if (!room) return res.status(404).json({ error: 'Room not found' });
  const guests = [...room.clients].filter((c) => c.role !== 'host').length;
  res.json({ code: room.code, members: room.clients.size, guests, live: !!room.live, track: publicTrack(room) });
});

app.put(
  '/api/rooms/:code/track',
  express.raw({ type: () => true, limit: MAX_TRACK_BYTES }),
  (req, res) => {
    const room = rooms.get(req.params.code.toUpperCase());
    if (!room) return res.status(404).json({ error: 'Room not found' });
    if (req.get('x-host-token') !== room.hostToken) return res.status(403).json({ error: 'Only the host can upload' });
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty file' });

    const oldBytes = room.track ? room.track.data.length : 0;
    if (totalStoredBytes() - oldBytes + req.body.length > MAX_TOTAL_BYTES) {
      return res.status(507).json({ error: 'Server is full right now, try again later' });
    }

    const type = (req.get('content-type') || '').startsWith('audio/') ? req.get('content-type') : 'application/octet-stream';
    let name = 'Track';
    try { name = decodeURIComponent(req.get('x-track-name') || 'Track'); } catch { /* keep default */ }
    name = name.slice(0, 120);
    room.track = { id: crypto.randomBytes(6).toString('hex'), name, type, data: req.body };
    room.playback = { playing: false, pos: 0 };
    room.live = null;
    room.lastActive = Date.now();
    for (const c of room.clients) c.ready = false;
    broadcast(room, stateMessage(room));
    broadcast(room, membersMessage(room));
    res.json({ track: publicTrack(room) });
  },
);

app.get('/api/rooms/:code/track/:id', (req, res) => {
  const room = rooms.get(req.params.code.toUpperCase());
  if (!room || !room.track || room.track.id !== req.params.id) return res.status(404).end();
  res.set({
    'Content-Type': room.track.type,
    'Content-Length': room.track.data.length,
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(room.track.data);
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 300);
  if (!text) return res.status(400).end();
  if (req.query.format === 'png') { // used by the Android app
    const png = await QRCode.toBuffer(text, { type: 'png', margin: 2, width: 480 });
    return res.type('image/png').send(png);
  }
  const svg = await QRCode.toString(text, { type: 'svg', margin: 1, width: 240 });
  res.type('image/svg+xml').send(svg);
});

// Handles errors such as an upload above the size limit.
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: `File too big (max ${MAX_TRACK_BYTES / 1024 / 1024} MB)` });
  }
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

// ---------------------------------------------------------------- WebSocket
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const room = rooms.get((url.searchParams.get('room') || '').toUpperCase());
  if (!room) {
    ws.send(JSON.stringify({ type: 'error', error: 'Room not found' }));
    return ws.close(4004, 'Room not found');
  }

  const isHost = url.searchParams.get('token') === room.hostToken;
  const client = {
    ws,
    id: crypto.randomBytes(4).toString('hex'),
    role: isHost ? 'host' : 'guest',
    name: isHost ? 'Host' : `Phone ${room.nextName++}`,
    ready: false,
    rtt: null,
    alive: true,
  };
  room.clients.add(client);
  room.lastActive = Date.now();

  ws.send(JSON.stringify({ type: 'welcome', id: client.id, role: client.role, name: client.name, code: room.code }));
  ws.send(stateMessage(room));
  broadcast(room, membersMessage(room));

  ws.on('pong', () => { client.alive = true; });

  ws.on('message', (raw, isBinary) => {
    room.lastActive = Date.now();

    // Live audio from the Android host: [1 byte type][float64 play time][opus packet].
    // Relay it untouched to every other phone. Skip phones that can't keep up.
    if (isBinary) {
      if (client.role !== 'host' || !room.live) return;
      for (const c of room.clients) {
        if (c !== client && c.ws.readyState === 1 && c.ws.bufferedAmount < 512 * 1024) {
          c.ws.send(raw, { binary: true });
        }
      }
      return;
    }

    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'ping': // clock sync: reply with server receive time
        ws.send(JSON.stringify({ type: 'pong', t0: msg.t0, t1: now() }));
        return;

      case 'status':
        client.ready = !!msg.ready;
        if (typeof msg.rtt === 'number') client.rtt = Math.round(msg.rtt);
        broadcast(room, membersMessage(room));
        return;
    }

    if (client.role !== 'host') return;

    if (msg.type === 'live-start') {
      room.live = {
        title: String(msg.title || 'Live from the host').slice(0, 120),
        sampleRate: 48000,
        channels: 2,
      };
      room.track = null;
      room.playback = { playing: false, pos: 0 };
      broadcast(room, stateMessage(room));
      return;
    }
    if (msg.type === 'live-stop') {
      room.live = null;
      broadcast(room, stateMessage(room));
      return;
    }

    if (!room.track) return;
    const dur = Number(msg.duration) || Infinity;
    const clampPos = (p) => Math.min(Math.max(0, Number(p) || 0), dur);

    switch (msg.type) {
      case 'play':
        room.playback = {
          playing: true,
          anchorTime: now() + LEAD_MS,
          anchorPos: clampPos(msg.pos ?? currentPos(room)),
        };
        break;
      case 'pause':
        room.playback = { playing: false, pos: clampPos(currentPos(room)) };
        break;
      case 'seek':
        room.playback = room.playback.playing
          ? { playing: true, anchorTime: now() + LEAD_MS, anchorPos: clampPos(msg.pos) }
          : { playing: false, pos: clampPos(msg.pos) };
        break;
      default:
        return;
    }
    broadcast(room, stateMessage(room));
  });

  ws.on('close', () => {
    room.clients.delete(client);
    room.lastActive = Date.now();
    broadcast(room, membersMessage(room));
  });
});

// Keep connections alive through proxies and drop dead ones.
setInterval(() => {
  for (const room of rooms.values()) {
    for (const c of room.clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }
}, 25_000);

// Clean up idle and old rooms.
setInterval(() => {
  const t = Date.now();
  for (const [code, room] of rooms) {
    const idle = room.clients.size === 0 && t - room.lastActive > ROOM_IDLE_MS;
    if (idle || t - room.createdAt > ROOM_MAX_AGE_MS) {
      for (const c of room.clients) c.ws.close(4010, 'Room expired');
      rooms.delete(code);
    }
  }
  for (const [key, code] of deviceRooms) if (!rooms.has(code)) deviceRooms.delete(key);
}, 60_000);

server.listen(PORT, () => console.log(`Party Sync listening on http://localhost:${PORT}`));
