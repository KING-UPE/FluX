import { SITE_URL } from './site';
import { STUN_ONLY } from './iceServers';
import type { BlockPath } from './blocks';

/**
 * Extra connections for large files. A browser spends about one processor core
 * per page on WebRTC, and on many computers that core is full long before the
 * network is. A hidden part of the page on its own subdomain gets a process, and
 * so a core, of its own. That needs the header from next.config.mjs; without it,
 * or without the subdomains, transfers simply use the main connection.
 */

/** More than this makes connections starve each other on ordinary computers. */
const MAX_LANES = 6;
/** Threads left for the page itself, the disk and everything else. */
const SPARE_THREADS = 2;
/** Smaller transfers are over before extra connections would pay off. */
export const LANES_FROM_BYTES = 8 * 1024 * 1024;
/** Blocks handed to a lane beyond what the browser has already taken. */
const LANE_QUEUE = 4;
/** Hidden parts cost memory, so drop them a while after the last transfer. */
const KEEP_FRAMES = 60_000;

export interface LaneSignal {
  description?: { type: RTCSdpType; sdp: string };
  candidate?: RTCIceCandidateInit;
}

interface Hints extends Navigator {
  /** Chromium only, which is also the only engine known to gain from lanes. */
  userAgentData?: { mobile: boolean };
  deviceMemory?: number;
}

function laneOrigin(index: number): string | null {
  const { protocol, hostname, port } = window.location;
  if (hostname !== new URL(SITE_URL).hostname && hostname !== 'localhost') return null;
  return `${protocol}//lane${index + 1}.${hostname}${port ? `:${port}` : ''}`;
}

/** How many lanes this device can make use of. Zero on phones and other browsers. */
export function usableLanes(): number {
  if (typeof window === 'undefined' || !laneOrigin(0)) return 0;
  const device = navigator as Hints;
  if (!device.userAgentData || device.userAgentData.mobile || (device.deviceMemory ?? 8) < 4) return 0;
  return Math.max(0, Math.min(MAX_LANES, (navigator.hardwareConcurrency || 1) - SPARE_THREADS));
}

// ── Hidden parts, shared by all transfers ───────────────────

interface Frame { element: HTMLIFrameElement; origin: string; isUp: boolean }

let frames: Frame[] = [];
const groups = new Set<LaneGroup>();
let dropTimer: ReturnType<typeof setTimeout> | undefined;

function onFrameMessage(e: MessageEvent) {
  const index = frames.findIndex(f => f.element.contentWindow === e.source && f.origin === e.origin);
  if (index < 0 || !e.data?.laneUp) return;
  frames[index].isUp = true;
  groups.forEach(group => group.frameUp(index));
}

function addFrames(count: number) {
  if (frames.length === 0) window.addEventListener('message', onFrameMessage);
  while (frames.length < count) {
    const origin = laneOrigin(frames.length);
    if (!origin) return;
    const element = document.createElement('iframe');
    // Not display:none, which lets browsers slow a part down.
    element.style.cssText = 'position:fixed;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    element.tabIndex = -1;
    element.setAttribute('aria-hidden', 'true');
    // Browsers that ask before a page may reach the local network apply that here too.
    element.allow = 'local-network-access; local-network';
    element.src = `${origin}/lane.html`;
    frames.push({ element, origin, isUp: false });
    document.body.appendChild(element);
  }
}

function dropFrames() {
  window.removeEventListener('message', onFrameMessage);
  frames.forEach(f => f.element.remove());
  frames = [];
}

// ── The lanes of one transfer ───────────────────────────────

class Lane implements BlockPath {
  private port: MessagePort;
  private open = false;
  private queued = 0;

  constructor(frame: Frame, offerer: boolean, on: {
    signal: (signal: LaneSignal) => void;
    open: (lane: Lane) => void;
    closed: (lane: Lane) => void;
    room: () => void;
    data: (frame: ArrayBuffer) => void;
  }) {
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    port1.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) on.data(data);
      else if (data.took) { this.queued -= data.took; on.room(); }
      else if (data.signal) on.signal(data.signal);
      else if (data.open) { this.open = true; on.open(this); }
      else if (data.closed) { this.open = false; port1.close(); on.closed(this); }
    };
    frame.element.contentWindow!.postMessage({ openLane: { iceServers: STUN_ONLY, offerer } }, frame.origin, [port2]);
  }

  isOpen() { return this.open; }
  hasRoom() { return this.open && this.queued < LANE_QUEUE; }

  send(block: ArrayBuffer) {
    this.queued++;
    this.port.postMessage(block, [block]);
  }

  signal(signal: LaneSignal) { this.port.postMessage({ signal }); }

  close() {
    this.open = false;
    this.port.onmessage = null;
    this.port.postMessage({ close: true });
  }
}

export interface LaneGroupCallbacks {
  /** Receiver only: this lane can be connected from now on. Tell the sender. */
  up?: (index: number) => void;
  /** Hand this to the lane with the same number on the other device. */
  signal: (index: number, signal: LaneSignal) => void;
  open?: (lane: BlockPath) => void;
  closed?: (lane: BlockPath) => void;
  room?: () => void;
  data?: (index: number, frame: ArrayBuffer) => void;
}

export class LaneGroup {
  public readonly count: number;

  private lanes = new Map<number, Lane>();
  private upThere = new Set<number>();
  private cb: LaneGroupCallbacks;
  private closed = false;

  /** Starts loading the hidden parts, which takes a moment. */
  constructor(count: number, cb: LaneGroupCallbacks) {
    this.count = count;
    this.cb = cb;
    groups.add(this);
    clearTimeout(dropTimer);
    addFrames(count);
  }

  /** Lanes that can carry data right now. */
  get openLanes(): BlockPath[] {
    return [...this.lanes.values()].filter(lane => lane.isOpen());
  }

  laneAt(index: number): BlockPath | undefined {
    return this.lanes.get(index);
  }

  /** Call once after creating the group: parts of an earlier transfer may still be up. */
  start() {
    frames.forEach((_, i) => this.frameUp(i));
  }

  /** Sender only: the other device has this lane up. */
  peerUp(index: number) {
    this.upThere.add(index);
    this.frameUp(index);
  }

  frameUp(index: number) {
    if (!this.isUp(index)) return;
    if (this.cb.up) this.cb.up(index);
    else if (this.upThere.has(index) && !this.lanes.has(index)) this.lane(index, true);
  }

  handleSignal(index: number, signal: LaneSignal) {
    if (!this.isUp(index)) return;
    const lane = this.lanes.get(index) ?? (signal.description?.type === 'offer' ? this.lane(index, false) : null);
    lane?.signal(signal);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.lanes.forEach(lane => lane.close());
    this.lanes.clear();
    groups.delete(this);
    if (groups.size === 0) dropTimer = setTimeout(dropFrames, KEEP_FRAMES);
  }

  private isUp(index: number): boolean {
    return !this.closed && index < this.count && !!frames[index]?.isUp;
  }

  private lane(index: number, offerer: boolean): Lane {
    const lane = new Lane(frames[index], offerer, {
      signal: signal => this.cb.signal(index, signal),
      open: l => this.cb.open?.(l),
      closed: l => { this.lanes.delete(index); this.cb.closed?.(l); },
      room: () => this.cb.room?.(),
      data: frame => this.cb.data?.(index, frame),
    });
    this.lanes.set(index, lane);
    return lane;
  }
}
