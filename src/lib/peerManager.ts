import { socketService, PeerInfo, TaggedCandidate, TaggedDescription } from './socket';
import { WebRTCConnection } from './webrtc';
import { fetchIceServers } from './iceServers';
import type { ConnectionPath } from './connectionPath';

export type PeerState = 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface Peer extends PeerInfo {
  state: PeerState;
  rtc?: WebRTCConnection;
  /** How files travel to this device, once the link is up. */
  path?: ConnectionPath;
  /** Why the link failed, when there is something the user can do about it. */
  problem?: string;
}

interface Entry {
  peer: Peer;
  /** Still in the room according to the signaling server. */
  present: boolean;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** Time for one attempt to open, before the initiator starts a fresh one. */
const ATTEMPT_TIMEOUT = 15_000;
const MAX_ATTEMPTS = 3;
/** The other side normally offers first; step in if nothing arrives. */
const OFFER_TIMEOUT = 8_000;
/** Two offers closer together than this crossed on the wire. */
const GLARE_WINDOW = 4_000;

const OUTDATED = 'That device has an old version of Flux open. Refresh it there.';

function newSessionId(): string {
  return Math.random().toString(36).slice(2, 12);
}

/**
 * Keeps one working WebRTC link per device in the room: decides who offers,
 * retries attempts that go nowhere, and lets links outlive signaling drops.
 */
export class PeerManager {
  private entries = new Map<string, Entry>();
  private iceServers: RTCIceServer[] = [];
  private onChange: (peers: Peer[]) => void;

  constructor(onChange: (peers: Peer[]) => void) {
    this.onChange = onChange;
  }

  /** Get relay credentials. Cheap to repeat, since a successful answer is cached. */
  async loadIceServers() {
    this.useIceServers(await fetchIceServers(late => this.useIceServers(late)));
  }

  private useIceServers(servers: RTCIceServer[]) {
    if (servers === this.iceServers) return;
    this.iceServers = servers;
    this.entries.forEach(entry => {
      const rtc = entry.peer.rtc;
      if (!rtc || rtc.isClosed) return;
      // A link that already works keeps going, and has the relays for its next repair.
      rtc.setIceServers(servers);
      if (entry.peer.state !== 'connecting') return;
      // This attempt began without relays. A direct route opens within moments, so
      // give it that long. Waiting out the glare window also makes sure the other
      // side takes our new offer instead of ignoring it as a crossed one.
      const wait = Math.max(0, GLARE_WINDOW - (Date.now() - rtc.createdAt));
      this.setTimer(entry, wait, () => this.open(entry, true));
    });
  }

  // ── Room membership ───────────────────────────────────────

  handleUserJoined(info: PeerInfo) {
    const entry = this.upsert(info);
    // A device that comes back after a drop is announced again. Leave a working
    // or half-finished link alone, or an active transfer would be cut off.
    const rtc = entry.peer.rtc;
    const isBusy = rtc && !rtc.isClosed && (rtc.isOpen || Date.now() - rtc.createdAt < ATTEMPT_TIMEOUT);
    if (isBusy) { this.publish(); return; }
    entry.attempts = 0;
    this.open(entry, true);
  }

  handleExistingUsers(list: PeerInfo[]) {
    const listed = new Set(list.map(p => p.id));
    this.entries.forEach((entry, id) => { if (!listed.has(id)) this.markGone(entry); });
    list.forEach(info => {
      const entry = this.upsert(info);
      if (!entry.peer.rtc || entry.peer.rtc.isClosed) {
        this.setTimer(entry, OFFER_TIMEOUT, () => this.open(entry, true));
      }
    });
    this.publish();
  }

  handleUserLeft(id: string) {
    const entry = this.entries.get(id);
    if (entry) this.markGone(entry);
  }

  /** Drop every link, e.g. when we moved to another room. */
  reset() {
    const all = [...this.entries.values()];
    this.entries.clear();
    all.forEach(entry => {
      clearTimeout(entry.timer);
      entry.peer.rtc?.close();
    });
    this.publish();
  }

  /** The user asked to try a failed device again. */
  retry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.attempts = 0;
    void this.loadIceServers();
    this.open(entry, true);
  }

  // ── Signaling ─────────────────────────────────────────────

  handleOffer(sender: string, offer: TaggedDescription) {
    const entry = this.entries.get(sender)
      ?? this.upsert({ id: sender, name: `Device ${sender.slice(0, 4)}`, deviceType: 'device' });
    if (!offer.sid) { this.fail(entry, OUTDATED); return; }

    const current = entry.peer.rtc;
    if (current && !current.isClosed) {
      // Same session: the other side is repairing the link we already have.
      if (current.sid === offer.sid) { void current.handleOffer(offer); return; }

      // Both sides offered at once. Exactly one offer has to win, and comparing
      // ids lets both devices reach the same verdict without talking about it.
      const offersCrossed = current.isInitiator && !current.isOpen
        && Date.now() - current.createdAt < GLARE_WINDOW;
      if (offersCrossed && socketService.selfId > sender) return;
    }
    void this.open(entry, false, offer.sid).handleOffer(offer);
  }

  handleAnswer(sender: string, answer: TaggedDescription) {
    const entry = this.entries.get(sender);
    if (!entry) return;
    if (!answer.sid) { this.fail(entry, OUTDATED); return; }
    if (entry.peer.rtc?.sid === answer.sid) void entry.peer.rtc.handleAnswer(answer);
  }

  handleCandidate(sender: string, candidate: TaggedCandidate) {
    const rtc = this.entries.get(sender)?.peer.rtc;
    if (rtc && rtc.sid === candidate.sid) rtc.handleCandidate(candidate);
  }

  // ── Links ─────────────────────────────────────────────────

  private open(entry: Entry, isInitiator: boolean, sid = newSessionId()): WebRTCConnection {
    const previous = entry.peer.rtc;
    const rtc = new WebRTCConnection({
      peerId: entry.peer.id,
      isInitiator,
      sid,
      iceServers: this.iceServers,
      signal: (event, payload) => socketService.signal(event, payload),
      onLinkChange: state => {
        if (entry.peer.rtc !== rtc) return;
        if (state === 'connected') {
          clearTimeout(entry.timer);
          entry.attempts = 0;
        } else if (!entry.present) {
          // Left the room and stopped responding: gone for good, not just a blip.
          this.remove(entry);
          return;
        }
        this.update(entry, { state });
      },
      onPathChange: path => {
        if (entry.peer.rtc === rtc) this.update(entry, { path });
      },
    });
    this.update(entry, { rtc, state: 'connecting', path: undefined, problem: undefined });
    // After swapping in the new link, so closing the old one is not seen as a loss.
    previous?.close();

    rtc.onClose(() => {
      if (entry.peer.rtc === rtc) this.handleLost(entry, rtc);
    });
    this.setTimer(entry, isInitiator ? ATTEMPT_TIMEOUT : ATTEMPT_TIMEOUT + OFFER_TIMEOUT, () => {
      if (!rtc.isOpen) rtc.close();
    });
    return rtc;
  }

  private handleLost(entry: Entry, rtc: WebRTCConnection) {
    if (this.entries.get(entry.peer.id) !== entry) return;
    if (!entry.present) { this.remove(entry); return; }

    entry.attempts += 1;
    if (entry.attempts >= MAX_ATTEMPTS) {
      this.fail(entry, 'Could not connect. A firewall or VPN may be blocking it.');
      return;
    }
    this.update(entry, { state: 'connecting' });
    void this.loadIceServers();
    // The initiator retries first. The other side only steps in if it stays quiet.
    this.setTimer(entry, rtc.isInitiator ? 1_000 : OFFER_TIMEOUT, () => this.open(entry, true));
  }

  private fail(entry: Entry, problem: string) {
    clearTimeout(entry.timer);
    const rtc = entry.peer.rtc;
    this.update(entry, { state: 'failed', problem, rtc: undefined });
    rtc?.close();
  }

  private markGone(entry: Entry) {
    entry.present = false;
    // The direct link does not need the server. If it still works, keep it until
    // the other side actually hangs up, so a running transfer can finish.
    if (entry.peer.rtc?.isOpen && entry.peer.state === 'connected') return;
    this.remove(entry);
  }

  private remove(entry: Entry) {
    clearTimeout(entry.timer);
    this.entries.delete(entry.peer.id);
    entry.peer.rtc?.close();
    this.publish();
  }

  // ── Bookkeeping ───────────────────────────────────────────

  private upsert(info: PeerInfo): Entry {
    let entry = this.entries.get(info.id);
    if (!entry) {
      entry = { peer: { ...info, state: 'connecting' }, present: true, attempts: 0 };
      this.entries.set(info.id, entry);
    }
    entry.present = true;
    entry.peer = { ...entry.peer, name: info.name, deviceType: info.deviceType };
    return entry;
  }

  private update(entry: Entry, change: Partial<Peer>) {
    entry.peer = { ...entry.peer, ...change };
    this.publish();
  }

  private setTimer(entry: Entry, ms: number, action: () => void) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.entries.get(entry.peer.id) === entry) action();
    }, ms);
  }

  private publish() {
    this.onChange([...this.entries.values()].map(entry => entry.peer));
  }
}
