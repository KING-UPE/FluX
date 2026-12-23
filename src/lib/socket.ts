import { io, Socket } from 'socket.io-client';

const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

/**
 * Production sets NEXT_PUBLIC_SIGNALING_URL. In local development the signaling
 * server runs on the same machine as the page, so a phone that opened the site by
 * LAN address has to reach it by that address too, not by its own "localhost".
 */
function getSignalingUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_SIGNALING_URL || '';
  let configured: URL | null = null;
  try { configured = envUrl ? new URL(envUrl) : null; } catch {
    console.error('NEXT_PUBLIC_SIGNALING_URL is not a valid URL:', envUrl);
  }

  if (configured && !LOCAL_HOSTS.includes(configured.hostname)) return configured.origin;
  if (typeof window === 'undefined') return configured?.origin ?? 'http://localhost:3001';

  const { protocol, hostname } = window.location;
  return `${protocol}//${hostname}:${configured?.port || '3001'}`;
}

// ── Device identity ─────────────────────────────────────────
const PREFIXES = [
  'Neon', 'Quantum', 'Dark', 'Cyber', 'Void', 'Flux',
  'Hyper', 'Zero', 'Apex', 'Onyx', 'Axion', 'Cryo',
  'Nova', 'Stealth', 'Prism', 'Arc', 'Ion', 'Helix'
];
const SUFFIXES = [
  'Vault', 'Pulse', 'Vector', 'Core', 'Link', 'Shell',
  'Node', 'Grid', 'Wire', 'Forge', 'Byte', 'Shard',
  'Drift', 'Cipher', 'Blade', 'Echo', 'Nexus', 'Port'
];
const NAME_KEY = 'flux-device-name';

function pick(list: string[]): string {
  return list[Math.floor(Math.random() * list.length)];
}

export function getOrCreateDeviceName(): string {
  if (typeof window === 'undefined') return 'Unknown';
  // Storage throws outright when the browser blocks site data.
  try {
    const saved = localStorage.getItem(NAME_KEY);
    if (saved) return saved;
  } catch {}
  const name = `${pick(PREFIXES)} ${pick(SUFFIXES)}`;
  try { localStorage.setItem(NAME_KEY, name); } catch {}
  return name;
}

function getDeviceType(): string {
  if (typeof navigator === 'undefined') return 'device';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android/.test(ua)) return 'phone';
  // iPadOS introduces itself as a Mac; only the touch screen gives it away.
  if (/Macintosh/.test(ua)) return navigator.maxTouchPoints > 1 ? 'phone' : 'laptop';
  if (/Windows/.test(ua)) return 'desktop';
  return 'device';
}

/** Known only to this tab and the server, which derives our public id from it. */
function createClientSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// ── Types ───────────────────────────────────────────────────
export interface PeerInfo { id: string; name: string; deviceType: string; }
export type ConnectionState = 'connecting' | 'waking' | 'connected' | 'failed';
/** Health of the signaling link *after* the room is up. */
export type SignalState = 'online' | 'reconnecting';

export type RoomTarget =
  /** Everyone on the same internet connection, found automatically. */
  | { kind: 'network' }
  | { kind: 'code'; code: string }
  /** A fresh room that only people with the code can enter. */
  | { kind: 'private' };

export interface RoomInfo {
  pin: string;
  /** True when this is the automatic room for the current network. */
  isNetworkRoom: boolean;
  /** Older signaling servers cannot create private rooms. */
  canGoPrivate: boolean;
}

export type JoinError = { reason: 'not_found' | 'too_many_attempts'; code: string };

export type SignalEvent = 'webrtc_offer' | 'webrtc_answer' | 'ice_candidate';

/** SDP and ICE messages carry the id of the connection attempt they belong to. */
export interface SignalTag { sid?: string; seq?: number }
export type TaggedDescription = RTCSessionDescriptionInit & SignalTag;
export type TaggedCandidate = RTCIceCandidateInit & SignalTag;

export interface SocketHandlers {
  onStateChange: (state: ConnectionState) => void;
  onSignalChange: (state: SignalState) => void;
  onRoomInfo: (info: RoomInfo) => void;
  onJoinError: (error: JoinError) => void;
  /** We changed room or identity: every existing peer link is obsolete. */
  onReset: () => void;
  onUserJoined: (peer: PeerInfo) => void;
  onExistingUsers: (peers: PeerInfo[]) => void;
  onUserLeft: (id: string) => void;
  onOffer: (sender: string, offer: TaggedDescription) => void;
  onAnswer: (sender: string, answer: TaggedDescription) => void;
  onCandidate: (sender: string, candidate: TaggedCandidate) => void;
}

/** Connecting for longer than this means the server is probably cold-starting. */
const WAKING_AFTER = 3_000;
/** Stop the first connection attempt here and offer a manual retry. */
const GIVE_UP_AFTER = 75_000;
const MAX_QUEUED_SIGNALS = 300;

class SocketService {
  public deviceName = '';
  /** The id other devices know us by. */
  public selfId = '';

  private socket: Socket | null = null;
  private handlers: SocketHandlers | null = null;
  private secret = '';
  private serverVersion = 1;

  private target: RoomTarget = { kind: 'network' };
  private pendingTarget: RoomTarget = { kind: 'network' };
  private pin = '';
  private joined = false;
  private outbox: Array<[SignalEvent, object]> = [];
  private timers: Array<ReturnType<typeof setTimeout>> = [];

  /**
   * @param beforeJoin resolves once we are able to answer connection offers.
   *                   Joining earlier would mean negotiating without TURN servers.
   */
  connect(target: RoomTarget, handlers: SocketHandlers, beforeJoin: Promise<unknown>) {
    this.disconnect();
    this.handlers = handlers;
    this.pendingTarget = target;
    this.deviceName = getOrCreateDeviceName();
    this.secret ||= createClientSecret();

    handlers.onStateChange('connecting');
    this.timers = [
      setTimeout(() => handlers.onStateChange('waking'), WAKING_AFTER),
      setTimeout(() => {
        this.disconnect();
        handlers.onStateChange('failed');
      }, GIVE_UP_AFTER),
    ];

    const socket = io(getSignalingUrl(), {
      // Some office, school and hotel networks block WebSockets. Falling back to
      // long polling keeps those devices able to join.
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5_000,
      timeout: 20_000,
    });
    this.socket = socket;

    socket.on('connect', async () => {
      await beforeJoin;
      if (this.socket === socket && socket.connected) this.sendJoin();
    });
    socket.on('disconnect', (reason) => {
      this.joined = false;
      if (this.pin) handlers.onSignalChange('reconnecting');
      // The one kind of drop the library does not retry by itself.
      if (reason === 'io server disconnect') socket.connect();
    });

    socket.on('room_info', (data: { pin: string; selfId?: string; network?: boolean; version?: number }) =>
      this.handleRoomInfo(data));
    socket.on('room_error', (data: { reason: JoinError['reason']; roomCode: string }) => {
      this.pendingTarget = this.pin ? this.target : { kind: 'network' };
      handlers.onJoinError({ reason: data.reason, code: data.roomCode });
    });

    socket.on('existing_users', handlers.onExistingUsers);
    socket.on('user_joined', handlers.onUserJoined);
    socket.on('user_left', handlers.onUserLeft);
    socket.on('webrtc_offer', (m: { sender: string; offer: TaggedDescription }) => handlers.onOffer(m.sender, m.offer));
    socket.on('webrtc_answer', (m: { sender: string; answer: TaggedDescription }) => handlers.onAnswer(m.sender, m.answer));
    socket.on('ice_candidate', (m: { sender: string; candidate: TaggedCandidate }) => handlers.onCandidate(m.sender, m.candidate));

    window.addEventListener('online', this.nudge);
    window.addEventListener('pageshow', this.nudge);
    window.addEventListener('pagehide', this.sayGoodbye);
    document.addEventListener('visibilitychange', this.nudge);
  }

  /** Move to another room without dropping the signaling link. */
  switchRoom(target: RoomTarget) {
    this.pendingTarget = target;
    if (!this.socket) return;
    if (this.serverVersion >= 2 && this.joined) {
      this.sendJoin(true);
      return;
    }
    // Older servers never leave the previous room, so start a new session there.
    this.pin = '';
    this.handlers?.onReset();
    this.socket.disconnect().connect();
  }

  /** Ask the server to re-announce us and resend the peer list. */
  rescan() {
    this.socket?.emit('rescan');
  }

  /** Relay to one peer. Held back while offline and delivered once we are back. */
  signal(event: SignalEvent, payload: object) {
    if (this.joined && this.socket?.connected) this.socket.emit(event, payload);
    else if (this.outbox.length < MAX_QUEUED_SIGNALS) this.outbox.push([event, payload]);
  }

  disconnect() {
    this.clearTimers();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.nudge);
      window.removeEventListener('pageshow', this.nudge);
      window.removeEventListener('pagehide', this.sayGoodbye);
      document.removeEventListener('visibilitychange', this.nudge);
    }
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = null;
    this.handlers = null;
    this.joined = false;
    this.pin = '';
    this.selfId = '';
    this.outbox = [];
  }

  private sendJoin(isSwitch = false) {
    // Coming back after a drop: ask for the room we were in, not the original one.
    const resume = !isSwitch && this.pin !== '';
    const target = resume ? this.target : this.pendingTarget;
    this.socket?.emit('join_room', {
      deviceName: this.deviceName,
      deviceType: getDeviceType(),
      clientSecret: this.secret,
      mode: target.kind,
      roomCode: resume ? this.pin : target.kind === 'code' ? target.code : undefined,
      resume,
    });
  }

  private handleRoomInfo(data: { pin: string; selfId?: string; network?: boolean; version?: number }) {
    const handlers = this.handlers;
    if (!handlers) return;
    this.clearTimers();

    const selfId = data.selfId ?? this.socket?.id ?? '';
    const isNewRoom = this.pin !== data.pin;
    if ((this.selfId && this.selfId !== selfId) || (this.pin && isNewRoom)) {
      this.outbox = [];
      handlers.onReset();
    }

    // Older servers silently use the network room when a code does not exist.
    const wanted = this.pendingTarget;
    if (isNewRoom && wanted.kind === 'code' && wanted.code !== data.pin) {
      handlers.onJoinError({ reason: 'not_found', code: wanted.code });
      this.pendingTarget = { kind: 'network' };
    }

    this.target = this.pendingTarget;
    this.pin = data.pin;
    this.selfId = selfId;
    this.serverVersion = data.version ?? 1;
    this.joined = true;

    handlers.onRoomInfo({
      pin: data.pin,
      isNetworkRoom: data.network ?? this.target.kind === 'network',
      canGoPrivate: this.serverVersion >= 2,
    });
    handlers.onStateChange('connected');
    handlers.onSignalChange('online');

    const queued = this.outbox;
    this.outbox = [];
    queued.forEach(([event, payload]) => this.socket?.emit(event, payload));
  }

  /** Come back after the page was restored or the device woke up or got online. */
  private nudge = () => {
    if (document.visibilityState === 'visible' && this.socket && !this.socket.connected) this.socket.connect();
  };

  /** Tell the room at once, so others are not left looking at a device that is gone. */
  private sayGoodbye = () => {
    this.socket?.disconnect();
  };

  private clearTimers() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }
}

export const socketService = new SocketService();
