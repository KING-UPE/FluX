import type { SignalEvent, TaggedCandidate, TaggedDescription } from './socket';
import { readPath, type ConnectionPath } from './connectionPath';

export type ChunkData = ArrayBuffer | string;

/**
 * Resume sending once the outgoing buffer has drained to this level.
 * Must stay well below the sender's high-water mark, otherwise
 * `bufferedamountlow` never fires and transfers stall.
 */
export const DC_LOW_WATER = 256 * 1024;

// ── ICE servers ─────────────────────────────────────────────

const STUN_ONLY: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
const TURN_TIMEOUT = 5_000;
/** Browsers slow down noticeably from five ICE servers on, so keep it to 1 + 3. */
const MAX_TURN_SERVERS = 3;

let cachedIceServers: RTCIceServer[] | null = null;

function firstUrl(server: RTCIceServer): string {
  return Array.isArray(server.urls) ? server.urls[0] ?? '' : server.urls;
}

/** Prefer one relay per transport: UDP is fastest, TLS on 443 passes most firewalls. */
function pickTurnServers(servers: RTCIceServer[]): RTCIceServer[] {
  const turn = servers.filter(s => /^turns?:/.test(firstUrl(s)));
  const kindOf = (s: RTCIceServer) => {
    const url = firstUrl(s);
    if (url.startsWith('turns:')) return 'tls';
    return url.includes('transport=tcp') ? 'tcp' : 'udp';
  };
  const picked = ['udp', 'tls', 'tcp']
    .map(kind => turn.find(s => kindOf(s) === kind))
    .filter((s): s is RTCIceServer => !!s);
  return picked.slice(0, MAX_TURN_SERVERS);
}

/**
 * Fetch TURN relay credentials from Metered.ca. Never rejects and never hangs:
 * a slow or failing TURN service must not keep the app from connecting at all.
 */
export async function fetchIceServers(): Promise<RTCIceServer[]> {
  if (cachedIceServers) return cachedIceServers;

  const apiKey = process.env.NEXT_PUBLIC_METERED_API_KEY;
  if (!apiKey) {
    console.warn('[TURN] No NEXT_PUBLIC_METERED_API_KEY set. Using STUN only, so some networks will not connect.');
    return STUN_ONLY;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT);
  try {
    const resp = await fetch(
      `https://flux.metered.live/api/v1/turn/credentials?apiKey=${apiKey}`,
      { signal: controller.signal }
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const servers: RTCIceServer[] = await resp.json();
    cachedIceServers = [...STUN_ONLY, ...pickTurnServers(servers)];
    return cachedIceServers;
  } catch (e) {
    // Not cached, so the next connection attempt gets another chance at TURN.
    console.error('[TURN] Could not get relay credentials, using STUN only:', e);
    return STUN_ONLY;
  } finally {
    clearTimeout(timer);
  }
}

// ── Connection ──────────────────────────────────────────────

/** ICE often heals by itself within a moment, so wait before renegotiating. */
const RESTART_DELAY = 2_500;
const RESTART_INTERVAL = 6_000;
/** Give up on a broken link after this long and fail its transfers. */
const RECOVERY_DEADLINE = 30_000;
/** How often to look up which way the data travels. */
const PATH_INTERVAL = 3_000;

export type LinkState = 'connected' | 'reconnecting';

export interface WebRTCOptions {
  peerId: string;
  /** The initiator makes the offers, for the first connection and for repairs. */
  isInitiator: boolean;
  /** Shared by both ends, so messages from an abandoned attempt can be ignored. */
  sid: string;
  iceServers: RTCIceServer[];
  signal: (event: SignalEvent, payload: object) => void;
  onLinkChange: (state: LinkState) => void;
  onPathChange: (path: ConnectionPath) => void;
}

/**
 * One direct link to one device, with a data channel for control messages and
 * file chunks. Survives short network losses by restarting ICE underneath the
 * channel; transfers simply pause and carry on.
 */
export class WebRTCConnection {
  public readonly peerId: string;
  public readonly sid: string;
  public readonly isInitiator: boolean;
  public readonly createdAt = Date.now();
  public readonly dataChannel: RTCDataChannel;

  private pc: RTCPeerConnection;
  private options: WebRTCOptions;
  private offerSeq = 0;
  private pendingCandidates: RTCIceCandidateInit[] = [];

  private listeners: Array<(data: ChunkData) => void> = [];
  /** Messages that arrive before the card has attached its receiver. */
  private unread: ChunkData[] = [];
  private closeListeners: Array<() => void> = [];

  private wasOpen = false;
  private closed = false;
  private recovering = false;
  private recoveryTimers: Array<ReturnType<typeof setTimeout>> = [];

  private path: ConnectionPath | null = null;
  private pathTimer?: ReturnType<typeof setInterval>;

  constructor(options: WebRTCOptions) {
    this.options = options;
    this.peerId = options.peerId;
    this.sid = options.sid;
    this.isInitiator = options.isInitiator;

    this.pc = new RTCPeerConnection({ iceServers: options.iceServers });
    this.pc.addEventListener('connectionstatechange', () => this.handleConnectionState());
    this.pc.addEventListener('icecandidate', e => {
      if (e.candidate) this.sendSignal('ice_candidate', 'candidate', e.candidate.toJSON());
    });

    // Both ends declare the same channel. Announcing it from one end only breaks
    // when both devices start connecting at the same moment.
    this.dataChannel = this.pc.createDataChannel('flux', { negotiated: true, id: 0, ordered: true });
    this.setupDataChannel(this.dataChannel);

    if (options.isInitiator) void this.sendOffer(false);
  }

  // ── Negotiation ───────────────────────────────────────────

  private sendSignal(event: SignalEvent, key: string, value: object, seq?: number) {
    this.options.signal(event, { to: this.peerId, [key]: { ...value, sid: this.sid, seq } });
  }

  private async sendOffer(iceRestart: boolean) {
    const seq = ++this.offerSeq;
    try {
      const offer = await this.pc.createOffer({ iceRestart });
      if (this.closed || seq !== this.offerSeq) return;
      await this.pc.setLocalDescription(offer);
      this.sendSignal('webrtc_offer', 'offer', { type: offer.type, sdp: offer.sdp }, seq);
    } catch (e) {
      if (!this.closed) console.error(`[P2P ${this.peerId.slice(0, 6)}] Could not create an offer:`, e);
    }
  }

  public async handleOffer(offer: TaggedDescription) {
    try {
      await this.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      this.flushCandidates();
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      this.sendSignal('webrtc_answer', 'answer', { type: answer.type, sdp: answer.sdp }, offer.seq);
    } catch (e) {
      if (!this.closed) console.error(`[P2P ${this.peerId.slice(0, 6)}] Could not answer an offer:`, e);
    }
  }

  public async handleAnswer(answer: TaggedDescription) {
    // An answer to an offer we have since replaced would corrupt the new one.
    if (answer.seq !== this.offerSeq || this.pc.signalingState !== 'have-local-offer') return;
    try {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      this.flushCandidates();
    } catch (e) {
      if (!this.closed) console.error(`[P2P ${this.peerId.slice(0, 6)}] Could not apply an answer:`, e);
    }
  }

  public handleCandidate(candidate: TaggedCandidate) {
    const init: RTCIceCandidateInit = {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment,
    };
    if (!this.pc.remoteDescription) this.pendingCandidates.push(init);
    else this.addCandidate(init);
  }

  private flushCandidates() {
    this.pendingCandidates.splice(0).forEach(c => this.addCandidate(c));
  }

  private addCandidate(candidate: RTCIceCandidateInit) {
    // Leftovers from before an ICE restart are rejected here, which is harmless.
    this.pc.addIceCandidate(candidate).catch(() => {});
  }

  // ── Link health ───────────────────────────────────────────

  private handleConnectionState() {
    const state = this.pc.connectionState;
    if (this.closed) return;

    if (state === 'connected') {
      this.stopRecovery();
      if (this.isOpen) {
        this.options.onLinkChange('connected');
        void this.checkPath();
      }
    } else if (state === 'disconnected' || state === 'failed') {
      // Never been open: the first attempt failed and is not worth repairing.
      if (!this.wasOpen) { if (state === 'failed') this.close(); return; }
      this.startRecovery(state === 'failed');
    } else if (state === 'closed') {
      this.close();
    }
  }

  private startRecovery(immediately: boolean) {
    if (this.recovering) return;
    this.recovering = true;
    this.options.onLinkChange('reconnecting');
    this.recoveryTimers.push(setTimeout(() => this.close(), RECOVERY_DEADLINE));
    if (!this.isInitiator) return;

    const restart = () => {
      void this.sendOffer(true);
      this.recoveryTimers.push(setTimeout(restart, RESTART_INTERVAL));
    };
    this.recoveryTimers.push(setTimeout(restart, immediately ? 0 : RESTART_DELAY));
  }

  private stopRecovery() {
    this.recovering = false;
    this.recoveryTimers.forEach(clearTimeout);
    this.recoveryTimers = [];
  }

  private setupDataChannel(ch: RTCDataChannel) {
    ch.binaryType = 'arraybuffer';
    ch.bufferedAmountLowThreshold = DC_LOW_WATER;

    ch.onopen = () => {
      this.wasOpen = true;
      this.options.onLinkChange('connected');
      // The browser may move to a better path later, or to another network.
      void this.checkPath();
      this.pathTimer = setInterval(() => void this.checkPath(), PATH_INTERVAL);
    };
    ch.onmessage = (e) => {
      if (this.listeners.length === 0) this.unread.push(e.data);
      else this.deliver(e.data);
    };
    // onerror is always followed by onclose, which is where cleanup happens.
    ch.onclose = () => this.close();
  }

  private async checkPath() {
    try {
      const path = readPath(await this.pc.getStats());
      if (this.closed || !path || path === this.path) return;
      this.path = path;
      this.options.onPathChange(path);
    } catch {
      // Only a label depends on this.
    }
  }

  private deliver(data: ChunkData) {
    // A throwing listener must not stop the others from seeing the chunk.
    this.listeners.slice().forEach(cb => {
      try { cb(data); } catch (err) { console.error('DataChannel listener error:', err); }
    });
  }

  // ── Public API ────────────────────────────────────────────

  public onData(cb: (data: ChunkData) => void) {
    this.listeners.push(cb);
    this.unread.splice(0).forEach(data => this.deliver(data));
  }

  public offData(cb: (data: ChunkData) => void) {
    this.listeners = this.listeners.filter(c => c !== cb);
  }

  /** Fires once when this connection can no longer carry data, so in-flight
   *  transfers can fail loudly instead of hanging at a frozen percentage. */
  public onClose(cb: () => void) {
    if (this.closed) { cb(); return; }
    this.closeListeners.push(cb);
  }

  public offClose(cb: () => void) {
    this.closeListeners = this.closeListeners.filter(c => c !== cb);
  }

  /** Send a control message. Returns false when the link is already gone. */
  public sendControl(message: object): boolean {
    if (!this.isOpen) return false;
    try {
      this.dataChannel.send(JSON.stringify(message));
      return true;
    } catch (e) {
      console.error('DataChannel send error:', e);
      return false;
    }
  }

  public get isOpen(): boolean {
    return !this.closed && this.dataChannel.readyState === 'open';
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public close() {
    if (this.closed) return;
    this.closed = true;
    this.stopRecovery();
    clearInterval(this.pathTimer);
    this.unread = [];
    try { this.dataChannel.close(); } catch {}
    try { this.pc.close(); } catch {}
    this.closeListeners.splice(0).forEach(cb => {
      try { cb(); } catch (err) { console.error('Close listener error:', err); }
    });
  }
}
