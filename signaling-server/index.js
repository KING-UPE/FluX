const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { Server } = require('socket.io');

// ── Tunables ────────────────────────────────────────────────
const envMs = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

/** How long a dropped device keeps its place before the room is told it left. */
const GRACE_MS = envMs('FLUX_GRACE_MS', 15_000);
/** How long an empty room keeps its code, so a reload or a shared link still works. */
const EMPTY_ROOM_MS = envMs('FLUX_EMPTY_ROOM_MS', 10 * 60_000);
/** Wrong codes allowed per network per minute, so codes cannot be guessed in bulk. */
const MAX_BAD_CODES = 20;
const BAD_CODE_WINDOW_MS = 60_000;

const PROTOCOL_VERSION = 2;
const CODE_PATTERN = /^\d{5}$/;

// socket.io answers its own requests on this server; only /health is left for us.
const server = http.createServer((req, res) => {
  const isHealthCheck = req.url.split('?')[0] === '/health';
  res.writeHead(isHealthCheck ? 200 : 404, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(isHealthCheck
    ? { status: 'ok', version: PROTOCOL_VERSION, uptime: process.uptime() }
    : { error: 'not found' }));
});
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  // A phone that drops off Wi-Fi never says goodbye. The old 120 s timeout left
  // it in the room for over two minutes as a device nobody could connect to.
  pingInterval: 15_000,
  pingTimeout: 20_000,
  // Only small SDP/ICE messages pass through here, never file data.
  maxHttpBufferSize: 256 * 1024,
});

// ── State ───────────────────────────────────────────────────
/** peerId -> { id, socket, name, deviceType, network, room, persistent, leaveTimer } */
const peers = new Map();
/** Room: { codes:Set, primaryCode, network, restored, members:Set<peerId>, emptyTimer } */
const codeToRoom = new Map();
const networkToRoom = new Map();
/** network -> { count, resetAt } */
const badCodes = new Map();

// ── Networks ────────────────────────────────────────────────

function expandIPv6(ip) {
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  return [...left, ...Array(missing).fill('0'), ...right].map(part => parseInt(part || '0', 16).toString(16));
}

function isPrivateIPv4(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Devices that share this key are treated as being on the same network. */
function networkKey(rawAddress) {
  let ip = String(rawAddress || '').split(',')[0].trim();
  const bracketed = ip.match(/^\[(.+)\](?::\d+)?$/);
  if (bracketed) ip = bracketed[1];
  ip = ip.split('%')[0];
  const v4WithPort = ip.match(/^(\d+\.\d+\.\d+\.\d+):\d+$/);
  if (v4WithPort) ip = v4WithPort[1];
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) ip = mapped[1];

  if (net.isIPv4(ip)) return isPrivateIPv4(ip) ? 'local' : ip;
  if (net.isIPv6(ip)) {
    const parts = expandIPv6(ip);
    const first = parseInt(parts[0], 16);
    const isLoopback = parts.slice(0, 7).every(p => p === '0') && parts[7] === '1';
    const isPrivate = (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
    // Every device in a home gets its own IPv6 address; the /64 is what they share.
    return isLoopback || isPrivate ? 'local' : `${parts.slice(0, 4).join(':')}::/64`;
  }
  return 'local';
}

function networkOf(socket) {
  return networkKey(socket.handshake.headers['x-forwarded-for'] || socket.conn.remoteAddress);
}

// ── Rooms ───────────────────────────────────────────────────

function unusedCode() {
  for (let i = 0; i < 200; i++) {
    const code = String(crypto.randomInt(10_000, 100_000));
    if (!codeToRoom.has(code)) return code;
  }
  throw new Error('No free room codes');
}

function createRoom(code = unusedCode()) {
  const room = { codes: new Set([code]), primaryCode: code, network: null, restored: false, members: new Set(), emptyTimer: null };
  codeToRoom.set(code, room);
  return room;
}

function bindNetwork(room, network) {
  room.network = network;
  networkToRoom.set(network, room);
}

function destroyRoom(room) {
  clearTimeout(room.emptyTimer);
  room.codes.forEach(code => codeToRoom.delete(code));
  if (networkToRoom.get(room.network) === room) networkToRoom.delete(room.network);
}

/**
 * Pick the room for a join request, or null when the code does not exist.
 *
 * `resume` marks a device coming back after a drop. If this process restarted in
 * the meantime it has forgotten every code, so the returning devices re-create the
 * room under the code they already share instead of being scattered.
 */
function resolveRoom({ code, wantsPrivate, wantsNetwork, resume, network }) {
  if (code) {
    const known = codeToRoom.get(code);
    if (known) {
      // A guest got back before the host did. Now that a device which belongs to the
      // network is here as well, let newcomers on that network find the room again.
      if (known.restored && !known.network && resume && wantsNetwork && !networkToRoom.has(network)) {
        bindNetwork(known, network);
      }
      return known;
    }
    if (!resume) return null;

    const networkRoom = wantsNetwork ? networkToRoom.get(network) : null;
    if (networkRoom) {
      networkRoom.codes.add(code);
      codeToRoom.set(code, networkRoom);
      return networkRoom;
    }
    const room = createRoom(code);
    room.restored = true;
    if (wantsNetwork) bindNetwork(room, network);
    return room;
  }

  if (wantsPrivate) return createRoom();

  const existing = networkToRoom.get(network);
  if (existing) return existing;
  const room = createRoom();
  bindNetwork(room, network);
  return room;
}

function tooManyBadCodes(network) {
  const entry = badCodes.get(network);
  return !!entry && entry.resetAt > Date.now() && entry.count >= MAX_BAD_CODES;
}

function recordBadCode(network) {
  const now = Date.now();
  const entry = badCodes.get(network);
  if (!entry || entry.resetAt <= now) badCodes.set(network, { count: 1, resetAt: now + BAD_CODE_WINDOW_MS });
  else entry.count += 1;
}

setInterval(() => {
  const now = Date.now();
  badCodes.forEach((entry, network) => { if (entry.resetAt <= now) badCodes.delete(network); });
}, BAD_CODE_WINDOW_MS).unref();

// ── Peers ───────────────────────────────────────────────────

const describePeer = peer => ({ id: peer.id, name: peer.name, deviceType: peer.deviceType });

function emitToRoom(room, exceptId, event, payload) {
  room.members.forEach(id => {
    if (id !== exceptId) peers.get(id)?.socket?.emit(event, payload);
  });
}

function leaveRoom(peer, { keepCode }) {
  const room = peer.room;
  if (!room) return;
  peer.room = null;
  room.members.delete(peer.id);
  emitToRoom(room, peer.id, 'user_left', peer.id);
  if (room.members.size > 0) return;

  if (!keepCode) { destroyRoom(room); return; }
  clearTimeout(room.emptyTimer);
  room.emptyTimer = setTimeout(() => destroyRoom(room), EMPTY_ROOM_MS);
  room.emptyTimer.unref();
}

function removePeer(peer) {
  clearTimeout(peer.leaveTimer);
  leaveRoom(peer, { keepCode: true });
  if (peers.get(peer.id) === peer) peers.delete(peer.id);
}

function onlinePeersIn(room, exceptId) {
  return [...room.members]
    .filter(id => id !== exceptId && peers.get(id)?.socket)
    .map(id => describePeer(peers.get(id)));
}

function cleanText(value, fallback, maxLength) {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLength) || fallback;
}

/**
 * The id other devices see. It is derived from a secret only the client knows, so
 * it stays the same across reconnects and server restarts, and one device cannot
 * take over another's id. Clients that send no secret fall back to the socket id.
 */
function peerIdFor(socket, secret) {
  if (typeof secret !== 'string' || secret.length < 16 || secret.length > 128) return socket.id;
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 24);
}

/** Look up or create the peer behind this socket, taking over from a dead socket. */
function claimPeer(socket, payload) {
  const id = peerIdFor(socket, payload.clientSecret);
  let peer = peers.get(id);
  if (!peer) {
    peer = { id, socket: null, room: null, leaveTimer: null, persistent: id !== socket.id };
    peers.set(id, peer);
  }
  clearTimeout(peer.leaveTimer);
  if (peer.socket && peer.socket !== socket) {
    peer.socket.data.peer = null;
    peer.socket.disconnect(true);
  }
  peer.socket = socket;
  peer.name = cleanText(payload.deviceName, 'Unknown device', 40);
  peer.deviceType = cleanText(payload.deviceType, 'device', 16);
  peer.network = networkOf(socket);
  socket.data.peer = peer;
  return peer;
}

io.on('connection', (socket) => {
  // One bad packet used to throw inside a handler and take the process down,
  // disconnecting every user. Reject anything that is not an object instead.
  const on = (event, handler) => socket.on(event, (payload) => {
    try {
      handler(payload && typeof payload === 'object' ? payload : {});
    } catch (error) {
      console.error(`Handler for ${event} failed:`, error);
    }
  });

  on('join_room', (payload) => {
    const peer = claimPeer(socket, payload);
    const code = CODE_PATTERN.test(String(payload.roomCode ?? '')) ? String(payload.roomCode) : null;
    const request = {
      code,
      resume: payload.resume === true,
      wantsPrivate: payload.mode === 'private',
      wantsNetwork: payload.mode === 'network',
      network: peer.network,
    };

    let room = null;
    if (code && !request.resume && tooManyBadCodes(peer.network)) {
      socket.emit('room_error', { reason: 'too_many_attempts', roomCode: code });
    } else {
      room = resolveRoom(request);
      if (!room) {
        recordBadCode(peer.network);
        socket.emit('room_error', { reason: 'not_found', roomCode: code });
      }
    }

    if (!room) {
      if (peer.room) return; // already somewhere useful, so stay there
      room = resolveRoom({ network: peer.network });
    }

    if (peer.room !== room) {
      leaveRoom(peer, { keepCode: false });
      clearTimeout(room.emptyTimer);
      room.members.add(peer.id);
      peer.room = room;
    }

    const shownCode = code && room.codes.has(code) ? code : room.primaryCode;
    socket.emit('room_info', {
      pin: shownCode,
      selfId: peer.id,
      network: room.network !== null && room.network === peer.network,
      version: PROTOCOL_VERSION,
    });
    socket.emit('existing_users', onlinePeersIn(room, peer.id));
    emitToRoom(room, peer.id, 'user_joined', describePeer(peer));
    console.log(`+ ${peer.name} [${peer.deviceType}] in room ${shownCode} (${room.members.size})`);
  });

  // Manual re-scan: resend the peer list and re-announce this device, so a
  // device that was missed (or whose P2P link died) can be picked up again.
  on('rescan', () => {
    const peer = socket.data.peer;
    if (!peer?.room) return;
    socket.emit('existing_users', onlinePeersIn(peer.room, peer.id));
    emitToRoom(peer.room, peer.id, 'user_joined', describePeer(peer));
  });

  // ── WebRTC signaling relay (tiny data only) ───────────────
  const relay = (event, key) => on(event, (payload) => {
    const from = socket.data.peer;
    const to = typeof payload.to === 'string' ? peers.get(payload.to) : null;
    // Only devices that share a room may signal each other.
    if (!from?.room || !to?.socket || to.room !== from.room) return;
    if (!payload[key] || typeof payload[key] !== 'object') return;
    to.socket.emit(event, { [key]: payload[key], sender: from.id });
  });
  relay('webrtc_offer', 'offer');
  relay('webrtc_answer', 'answer');
  relay('ice_candidate', 'candidate');

  socket.on('disconnect', (reason) => {
    const peer = socket.data.peer;
    if (!peer || peer.socket !== socket) return;
    peer.socket = null;

    // A page that closes says so explicitly. Anything else may be a short network
    // drop, so hold the place briefly rather than tearing down working transfers.
    const leftOnPurpose = reason === 'client namespace disconnect';
    if (leftOnPurpose || !peer.persistent) {
      removePeer(peer);
    } else {
      peer.leaveTimer = setTimeout(() => removePeer(peer), GRACE_MS);
      peer.leaveTimer.unref();
    }
    console.log(`- ${peer.name} (${reason})`);
  });
});

// `--port` wins so local dev can pin 3001 cross-platform (npm scripts cannot
// set env vars portably, and PORT is often already taken by the Next dev server).
// SIGNALING_PORT then PORT keep hosted deployments such as Railway working.
function resolvePort() {
  const flagIndex = process.argv.indexOf('--port');
  const fromFlag = flagIndex !== -1 ? Number(process.argv[flagIndex + 1]) : NaN;
  if (Number.isInteger(fromFlag) && fromFlag > 0) return fromFlag;
  return process.env.SIGNALING_PORT || process.env.PORT || 3001;
}

const PORT = resolvePort();
server.listen(PORT, () => console.log(`FLUX signaling server on port ${PORT}`));
