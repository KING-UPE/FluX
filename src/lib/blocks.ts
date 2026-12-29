/**
 * Splits a transfer into numbered blocks, so it can travel over several
 * connections at once and still come out in order, complete and without doubles.
 * Nothing in here knows about WebRTC or files, which keeps it testable.
 */

/** Payload per block. Every browser that uses lanes takes messages of this size. */
export const BLOCK_SIZE = 64 * 1024;
/** Blocks the receiver may have to hold while an earlier one is on its way: 64 MB. */
export const WINDOW = 1024;
/** Tell the sender about progress at least every so many blocks. */
export const ACK_EVERY = 8;
/** A lane that delivers nothing for this long is left out until it does. */
const STALL_TIME = 2_000;
const CHECK_INTERVAL = 250;
const HEADER = 4;

export function packBlock(seq: number, data: Uint8Array): ArrayBuffer {
  const frame = new Uint8Array(HEADER + data.byteLength);
  new DataView(frame.buffer).setUint32(0, seq);
  frame.set(data, HEADER);
  return frame.buffer;
}

export function unpackBlock(frame: ArrayBuffer): { seq: number; data: Uint8Array<ArrayBuffer> } {
  if (frame.byteLength < HEADER) throw new Error('received a damaged block');
  return { seq: new DataView(frame).getUint32(0), data: new Uint8Array(frame, HEADER) };
}

// ── Receiving ───────────────────────────────────────────────

/** Puts blocks back in order. Each comes out once, however often it arrives. */
export class BlockOrder<T> {
  private next = 0;
  private held = new Map<number, T>();

  /** The last block that is here without a gap before it. */
  get complete(): number { return this.next - 1; }

  /** Everything that can be used now that this block is here, in order. */
  take(seq: number, item: T): Array<{ seq: number; item: T }> {
    if (seq < this.next || this.held.has(seq)) return [];
    // The sender never runs this far ahead, so the number cannot be right.
    if (seq >= this.next + WINDOW * 2) throw new Error('received a block that was not expected');
    this.held.set(seq, item);

    const ready: Array<{ seq: number; item: T }> = [];
    while (this.held.has(this.next)) {
      ready.push({ seq: this.next, item: this.held.get(this.next)! });
      this.held.delete(this.next++);
    }
    return ready;
  }
}

// ── Sending ─────────────────────────────────────────────────

/** One connection that can carry blocks. */
export interface BlockPath {
  isOpen(): boolean;
  hasRoom(): boolean;
  send(frame: ArrayBuffer): void;
}

interface Pending {
  size: number;
  /** Not set for control messages, which only ever use the reliable main channel. */
  path?: BlockPath;
  read?: () => Promise<Uint8Array>;
  /** Sent a second time already, because its lane was slow at the very end. */
  helped?: boolean;
}

interface LaneState {
  sent: number;
  delivered: number;
  movedAt: number;
}

export class BlockSender {
  /** Payload bytes the receiver has confirmed, without gaps. */
  public confirmedBytes = 0;

  private main: BlockPath;
  private lanes = new Map<BlockPath, LaneState>();
  private next = 0;
  private confirmed = -1;
  private arrived = -1;
  private pending = new Map<number, Pending>();
  private resend = new Set<number>();
  private lastLane: BlockPath | null = null;

  private stopped = false;
  private wake: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval>;

  constructor(main: BlockPath) {
    this.main = main;
    this.timer = setInterval(() => { this.checkStalled(); this.notify(); }, CHECK_INTERVAL);
  }

  addLane(lane: BlockPath) {
    this.lanes.set(lane, { sent: 0, delivered: 0, movedAt: Date.now() });
    this.notify();
  }

  /** The connection is gone. Whatever it still carried goes out over the others. */
  removeLane(lane: BlockPath) {
    this.lanes.delete(lane);
    this.giveUpOn(lane);
    this.notify();
  }

  /** Number for a control message that has to stay in step with the data. */
  async takeControlNumber(): Promise<number> {
    await this.windowRoom();
    this.pending.set(this.next, { size: 0 });
    return this.next++;
  }

  /** Wait until there is room for one more block. */
  async room(): Promise<void> {
    await this.windowRoom();
    while (!this.stopped && !this.pick()) {
      await this.change();
      await this.sendAgain();
    }
  }

  /** Wait until the receiver has caught up enough to take another number. */
  private async windowRoom(): Promise<void> {
    while (!this.stopped) {
      await this.sendAgain();
      if (this.next - this.confirmed <= WINDOW) return;
      await this.change();
    }
  }

  /** Send a block. `read` gets the same bytes again, should the block get lost. */
  send(data: Uint8Array, read: () => Promise<Uint8Array>) {
    if (this.stopped) return;
    const path = this.pick() ?? this.main;
    const seq = this.next++;
    this.pending.set(seq, { size: data.byteLength, path, read });
    this.handOver(path, seq, data);
  }

  /**
   * The receiver has saved everything up to and including `upTo`, and has
   * `arrived` at hand. The two differ while its disk is slower than the network.
   */
  confirm(upTo: number, arrived = upTo) {
    if (!Number.isInteger(upTo) || !Number.isInteger(arrived) || Math.max(upTo, arrived) >= this.next) return;
    this.arrived = Math.max(this.arrived, arrived, upTo);
    while (this.confirmed < upTo) {
      const seq = ++this.confirmed;
      const p = this.pending.get(seq);
      this.confirmedBytes += p?.size ?? 0;
      this.pending.delete(seq);
      this.resend.delete(seq);
    }
    this.notify();
  }

  /** How many blocks the receiver has got over this lane, doubles included. */
  delivered(lane: BlockPath, count: number) {
    const state = this.lanes.get(lane);
    if (!state || !Number.isInteger(count) || count <= state.delivered) return;
    state.delivered = count;
    state.movedAt = Date.now();
  }

  /** Wait until the receiver has confirmed every block of data. */
  async settled(): Promise<void> {
    while (!this.stopped) {
      this.helpSlowLanes();
      await this.sendAgain();
      if (this.stopped || ![...this.pending.values()].some(p => p.read)) return;
      await this.change();
    }
  }

  /** Something may have made room, e.g. a queue got shorter. */
  notify() {
    this.wake.splice(0).forEach(resolve => resolve());
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.pending.clear();
    this.resend.clear();
    this.notify();
  }

  private change(): Promise<void> {
    return new Promise(resolve => this.wake.push(resolve));
  }

  private isStalled({ sent, delivered, movedAt }: LaneState): boolean {
    return sent > delivered && Date.now() - movedAt >= STALL_TIME;
  }

  /** The next connection with room, in turns. The main one only when no lane works. */
  private pick(except?: BlockPath): BlockPath | null {
    const working = [...this.lanes].filter(([l, state]) => l !== except && l.isOpen() && !this.isStalled(state)).map(([l]) => l);
    const turn = working.findIndex(l => l === this.lastLane) + 1;
    for (let i = 0; i < working.length; i++) {
      const lane = working[(turn + i) % working.length];
      if (lane.hasRoom()) return lane;
    }
    return working.length === 0 && this.main.hasRoom() ? this.main : null;
  }

  private handOver(path: BlockPath, seq: number, data: Uint8Array) {
    const state = this.lanes.get(path);
    if (state) {
      if (state.sent === state.delivered) state.movedAt = Date.now(); // it was idle until now
      state.sent++;
      this.lastLane = path;
    }
    path.send(packBlock(seq, data));
  }

  private async sendAgain() {
    for (const seq of [...this.resend].sort((a, b) => a - b)) {
      const block = this.pending.get(seq);
      if (!block?.read) { this.resend.delete(seq); continue; }
      const path = this.pick(block.path);
      if (!path) return;
      const data = await block.read();
      // Confirmed, or everything stopped, while the file was being read.
      if (this.stopped || !this.pending.has(seq)) continue;
      this.resend.delete(seq);
      block.path = path;
      this.handOver(path, seq, data);
    }
  }

  /** Send what this lane still carried over the others. */
  private giveUpOn(lane: BlockPath) {
    this.pending.forEach((p, seq) => { if (p.path === lane && seq > this.arrived) this.resend.add(seq); });
  }

  private checkStalled() {
    this.lanes.forEach((state, lane) => { if (this.isStalled(state)) this.giveUpOn(lane); });
  }

  /** At the end, lanes with nothing left to do repeat what slower ones still carry. */
  private helpSlowLanes() {
    let idle = [...this.lanes].filter(([l, state]) => l.isOpen() && state.sent === state.delivered).length;
    for (const [seq, p] of this.pending) {
      if (idle === 0) return;
      if (!p.read || p.helped || seq <= this.arrived) continue;
      p.helped = true;
      this.resend.add(seq);
      idle--;
    }
  }
}
