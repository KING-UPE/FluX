import { WebRTCConnection, ChunkData, DC_LOW_WATER } from './webrtc';
import { Crc32, ZipBuilder } from './zip';
import { ACK_EVERY, BLOCK_SIZE, BlockOrder, BlockSender, unpackBlock } from './blocks';
import { LANES_FROM_BYTES, LaneGroup, usableLanes, type LaneSignal } from './lanes';
import {
  FluxFile,
  sanitizePath,
  baseName,
  numberedPath,
  formatBytes,
  formatDuration,
  supportsFileSystemAccess,
  supportsDirectoryPicker,
} from './fileUtils';

const CHUNK_SIZE = 16 * 1024;            // iOS Safari SCTP is unhappy above this
const READ_SIZE = 2 * 1024 * 1024;       // how much of the file we pull into memory at once
const HIGH_WATER = 2 * 1024 * 1024;      // pause sending once this much is queued
const MAIN_QUEUE = 512 * 1024;           // same, while a transfer is split into blocks
const ACK_INTERVAL = 100;                // how often to confirm blocks when only few arrive
const ACCEPT_TIMEOUT = 180_000;          // give up if the peer never answers
const DISK_BATCH = 1024 * 1024;          // group small chunks into one disk write
const MEMORY_BATCH = 16 * 1024 * 1024;   // hand buffered bytes to a Blob this often
const MAX_LISTED_FILES = 200;            // cap the preview list in the request payload

/** Above this, browsers that cannot write straight to disk may run out of room. */
export const LARGE_DOWNLOAD_WARN_BYTES = 1.5 * 1024 * 1024 * 1024;

export type TransferPhase = 'waiting' | 'transferring' | 'packaging' | 'done';
/** 'auto' picks the best the browser offers, 'separate' saves every file on its own. */
export type SaveMode = 'auto' | 'zip' | 'separate';
/** Where the received bytes actually end up. */
export type SaveTarget = 'disk' | 'zip' | 'download';

export interface TransferStats {
  progress: number;      // 0-100
  speedStr: string;      // "12.5 MB/s"
  etaStr: string;        // "1:45"
  fileName: string;
  bytesDone: number;
  totalBytes: number;
  fileIndex: number;     // 1-based, for "3 of 12"
  totalFiles: number;
  phase: TransferPhase;
  saveTarget?: SaveTarget;
}

export interface IncomingFileInfo {
  name: string;
  size: number;
  type: string;
}

export interface IncomingRequest {
  id: string;
  totalFiles: number;
  totalSize: number;
  files: IncomingFileInfo[];
  /** True when the sender only listed the first MAX_LISTED_FILES names. */
  truncated: boolean;
}

/** A finished download the user can re-save if the browser blocked the auto-click. */
export interface SavedItem {
  name: string;
  url: string;
  size: number;
}

/** File System Access API — still absent from TS's DOM lib. */
interface FilePickerWindow {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<FileSystemFileHandle>;
}

type CancelReason =
  | 'busy' | 'declined' | 'expired'
  | 'sender_cancel' | 'receiver_cancel'
  | 'sender_error' | 'receiver_error';

/** What the other side sees when a transfer ends early. */
const CANCEL_TEXT: Record<CancelReason, string> = {
  busy: 'That device is busy with another transfer.',
  declined: 'The other device declined the transfer.',
  expired: 'The request expired before it was accepted.',
  sender_cancel: 'The sender cancelled the transfer.',
  receiver_cancel: 'The other device cancelled the transfer.',
  sender_error: 'The sender could not finish sending. Ask them to try again.',
  receiver_error: 'The other device could not save the files. It may be out of space.',
};
const FAILURE_REASONS = ['sender_error', 'receiver_error', 'expired'];
const LINK_LOST = 'The connection was lost before the transfer finished.';

/** Every control frame that crosses the data channel. */
interface ControlMessage {
  type?: string;
  id?: string;
  reason?: string;
  index?: number;
  name?: string;
  size?: number;
  mimeType?: string;
  totalFiles?: number;
  totalSize?: number;
  truncated?: boolean;
  files?: IncomingFileInfo[];
  /** Extra connections on offer. In 'ready' it also means: send numbered blocks. */
  lanes?: number;
  lane?: number;
  signal?: LaneSignal;
  /** Place among the numbered blocks, for messages that must stay in step with them. */
  seq?: number;
  upTo?: number;
  arrived?: number;
  /** Blocks that came over each lane so far, doubles included. */
  counts?: number[];
}

function newTransferId(): string {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Blob.arrayBuffer() is missing on older iOS Safari; fall back to FileReader. */
function readBlob(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Speed over a trailing window rather than the whole transfer, so the number
 * reacts to the link actually slowing down instead of drifting toward an average.
 */
class SpeedMeter {
  private samples: Array<[number, number]> = [];

  reset() { this.samples = []; }

  push(totalBytes: number) {
    const now = Date.now();
    this.samples.push([now, totalBytes]);
    while (this.samples.length > 2 && now - this.samples[0][0] > 3000) this.samples.shift();
  }

  bytesPerSecond(): number {
    if (this.samples.length < 2) return 0;
    const [t0, b0] = this.samples[0];
    const [t1, b1] = this.samples[this.samples.length - 1];
    const dt = (t1 - t0) / 1000;
    return dt > 0 ? Math.max(0, (b1 - b0) / dt) : 0;
  }
}

// ════════════════════════════════════════════════════════════
//  Sender
// ════════════════════════════════════════════════════════════

export interface SenderCallbacks {
  onStats: (stats: TransferStats) => void;
  onDone: () => void;
  onError: (message: string) => void;
  onCancelled: (message: string) => void;
}

export class FileSender {
  public readonly id = newTransferId();

  private files: FluxFile[];
  private rtc: WebRTCConnection;
  private cb: SenderCallbacks;

  private totalSize = 0;
  private totalQueued = 0;   // handed to the data channel
  private totalSent = 0;     // of those, the bytes that have left its queue
  private currentName = '';  // file being read, which runs ahead of the one being sent
  private shownIndex = 0;    // file the sent bytes have reached
  private shownEnd = 0;      // where that file ends, counted in bytes from the start
  private phase: TransferPhase = 'waiting';

  private meter = new SpeedMeter();
  private lastEmit = 0;
  private started = false;
  private stopped = false;

  private dataHandler: ((data: ChunkData) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  private lanes: LaneGroup | null = null;
  private blocks: BlockSender | null = null;
  private onMainRoom = () => this.blocks?.notify();
  private acceptTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(files: FluxFile[], rtc: WebRTCConnection, cb: SenderCallbacks) {
    this.files = files;
    this.rtc = rtc;
    this.cb = cb;
    this.totalSize = files.reduce((sum, f) => sum + f.file.size, 0);
    this.shownEnd = files[0]?.file.size ?? 0;
  }

  public get isActive(): boolean {
    return this.started && !this.stopped;
  }

  public start() {
    if (this.started) return;
    this.started = true;

    if (this.files.length === 0) { this.fail('No files selected.'); return; }
    if (!this.rtc.isOpen) { this.fail('That device is not connected.'); return; }

    this.dataHandler = data => { if (typeof data === 'string') this.handleControl(data); };
    this.rtc.onData(this.dataHandler);

    this.closeHandler = () => this.fail(LINK_LOST);
    this.rtc.onClose(this.closeHandler);

    // A relay is the slow part itself, so more connections would not help there.
    const lanes = this.totalSize >= LANES_FROM_BYTES && this.rtc.currentPath !== 'relay' ? usableLanes() : 0;
    if (lanes > 0) {
      this.lanes = new LaneGroup(lanes, {
        signal: (lane, signal) => this.rtc.sendControl({ type: 'lane_signal', id: this.id, lane, signal }),
        open: lane => this.blocks?.addLane(lane),
        closed: lane => this.blocks?.removeLane(lane),
        room: () => this.blocks?.notify(),
      });
    }

    this.rtc.sendControl({
      type: 'transfer_req',
      id: this.id,
      lanes: lanes || undefined,
      totalFiles: this.files.length,
      totalSize: this.totalSize,
      truncated: this.files.length > MAX_LISTED_FILES,
      files: this.files.slice(0, MAX_LISTED_FILES).map(f => ({
        name: f.path,
        size: f.file.size,
        type: f.file.type,
      })),
    });

    this.emit(true);
    this.acceptTimer = setTimeout(() => {
      if (this.phase === 'waiting') this.fail('The other device did not respond in time.', 'expired');
    }, ACCEPT_TIMEOUT);
  }

  /** Stop sending and tell the peer, e.g. the user pressed Cancel. */
  public cancel(message = 'Transfer cancelled.') {
    if (this.stopped) return;
    this.rtc.sendControl({ type: 'cancel', id: this.id, reason: 'sender_cancel' });
    this.teardown();
    this.cb.onCancelled(message);
  }

  /** Drop listeners without notifying anyone — used when the card unmounts. */
  public destroy() {
    this.teardown();
  }

  private handleControl(raw: string) {
    let msg: ControlMessage;
    try { msg = JSON.parse(raw) as ControlMessage; } catch { return; }
    // Messages for someone else's transfer (or the peer's own outgoing one).
    if (!msg.id || msg.id !== this.id) return;
    if (this.stopped) return;

    if (msg.type === 'ready' && this.phase === 'waiting') {
      if (this.acceptTimer) { clearTimeout(this.acceptTimer); this.acceptTimer = null; }
      this.phase = 'transferring';
      this.meter.reset();
      this.meter.push(0);
      this.emit(true);
      if (msg.lanes && this.lanes) this.useBlocks();
      void this.pump();
    } else if (msg.type === 'lane_up') {
      this.lanes?.peerUp(msg.lane ?? -1);
    } else if (msg.type === 'lane_signal') {
      if (msg.signal) this.lanes?.handleSignal(msg.lane ?? -1, msg.signal);
    } else if (msg.type === 'blocks_ack') {
      if (Array.isArray(msg.counts)) msg.counts.forEach((count, i) => this.countDelivered(i, count));
      this.blocks?.confirm(msg.upTo ?? -1, msg.arrived);
      this.emit();
    } else if (msg.type === 'cancel') {
      this.teardown();
      const text = CANCEL_TEXT[msg.reason as CancelReason] ?? CANCEL_TEXT.receiver_cancel;
      if (FAILURE_REASONS.includes(msg.reason ?? '')) this.cb.onError(text);
      else this.cb.onCancelled(text);
    } else if (msg.type === 'transfer_complete_ack') {
      this.phase = 'done';
      this.totalSent = this.totalSize;
      this.emit(true);
      this.teardown();
      this.cb.onDone();
    }
  }

  /** Lanes connect while the other side decides. Late ones join in as they open. */
  private useBlocks() {
    const channel = this.rtc.dataChannel;
    this.blocks = new BlockSender({
      isOpen: () => channel.readyState === 'open',
      hasRoom: () => channel.bufferedAmount < MAIN_QUEUE,
      send: frame => { if (channel.readyState === 'open') channel.send(frame); },
    });
    channel.addEventListener('bufferedamountlow', this.onMainRoom);
    this.lanes?.openLanes.forEach(lane => this.blocks?.addLane(lane));
  }

  private countDelivered(index: number, count: number) {
    const lane = this.lanes?.laneAt(index);
    if (lane) this.blocks?.delivered(lane, count);
  }

  private async sendInStep(message: ControlMessage) {
    const seq = await this.blocks?.takeControlNumber();
    if (!this.stopped) this.rtc.sendControl({ ...message, seq });
  }

  private async pump() {
    const channel = this.rtc.dataChannel;
    const chunkSize = this.blocks ? BLOCK_SIZE : CHUNK_SIZE;

    try {
      for (let i = 0; i < this.files.length; i++) {
        if (this.stopped) return;

        const { file, path } = this.files[i];
        this.currentName = path;

        await this.sendInStep({
          type: 'file_start',
          id: this.id,
          index: i,
          name: path,
          size: file.size,
          mimeType: file.type,
        });
        this.emit(true);

        let offset = 0;
        while (offset < file.size) {
          if (this.stopped) return;
          if (channel.readyState !== 'open') { this.fail(LINK_LOST); return; }

          const slice = file.slice(offset, Math.min(offset + READ_SIZE, file.size));
          const buffer = new Uint8Array(await readBlob(slice));
          if (buffer.byteLength === 0) {
            // The file shrank or became unreadable (moved/unmounted mid-transfer).
            this.fail(`Could not read "${baseName(path)}" — the file may have changed.`);
            return;
          }
          const start = offset;
          offset += buffer.byteLength;

          let pos = 0;
          while (pos < buffer.byteLength) {
            if (this.stopped) return;
            if (channel.readyState !== 'open') { this.fail(LINK_LOST); return; }

            if (this.blocks) await this.blocks.room();
            else await this.waitForDrain(channel, HIGH_WATER, DC_LOW_WATER);
            if (this.stopped) return;
            if (channel.readyState !== 'open') { this.fail(LINK_LOST); return; }

            const end = Math.min(pos + chunkSize, buffer.byteLength);
            if (this.blocks) {
              const source = file.slice(start + pos, start + end);
              this.blocks.send(buffer.subarray(pos, end), async () => new Uint8Array(await readBlob(source)));
            } else {
              channel.send(buffer.slice(pos, end));
            }
            this.totalQueued += end - pos;
            pos = end;
            this.emit();
          }
        }

        if (this.stopped) return;
        await this.sendInStep({ type: 'file_done', id: this.id, index: i });
      }

      if (this.stopped) return;
      await this.sendInStep({ type: 'all_done', id: this.id });

      // Up to HIGH_WATER is still queued, which takes a while on a slow link.
      if (this.blocks) await this.blocks.settled();
      else await this.waitForDrain(channel, 0, 0);
      if (this.stopped) return;

      // Bytes are out the door, but the receiver may still be zipping or
      // flushing to disk — say so instead of sitting at "Sending 100%".
      this.phase = 'packaging';
      this.emit(true);
    } catch (e) {
      // Usually a file that was moved, renamed or deleted after it was picked.
      this.fail(`Could not read "${baseName(this.currentName)}": ${(e as Error).message}`);
    }
  }

  /**
   * Block until the outgoing buffer drains. The previous implementation gave up
   * after a fixed 150 ms whether or not the buffer had cleared, which let the
   * queue grow unbounded on slow links until send() threw.
   *
   * Waits only if more than `limit` is queued, and then until `target` is left.
   */
  private waitForDrain(channel: RTCDataChannel, limit: number, target: number): Promise<void> {
    if (channel.bufferedAmount <= limit) return Promise.resolve();

    return new Promise<void>(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        channel.removeEventListener('bufferedamountlow', onLow);
        clearInterval(poll);
        resolve();
      };
      const onLow = () => { if (channel.bufferedAmount <= target) finish(); };
      channel.addEventListener('bufferedamountlow', onLow);
      // Keeps the progress moving, and is a safety net: some browsers drop
      // bufferedamountlow under load.
      const poll = setInterval(() => {
        if (this.stopped || channel.readyState !== 'open' || channel.bufferedAmount <= target) finish();
        else this.emit();
      }, 50);
    });
  }

  private emit(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmit < 150) return;
    this.lastEmit = now;

    // The queue also holds a few control messages, so never let the count go back.
    const sent = this.blocks ? this.blocks.confirmedBytes : this.totalQueued - this.rtc.dataChannel.bufferedAmount;
    this.totalSent = Math.max(this.totalSent, sent);
    while (this.totalSent >= this.shownEnd && this.shownIndex < this.files.length - 1) {
      this.shownEnd += this.files[++this.shownIndex].file.size;
    }

    this.meter.push(this.totalSent);
    const bps = this.meter.bytesPerSecond();
    const remaining = Math.max(0, this.totalSize - this.totalSent);

    this.cb.onStats({
      progress: this.totalSize === 0
        ? (this.phase === 'waiting' ? 0 : 100)
        : Math.min(100, (this.totalSent / this.totalSize) * 100),
      speedStr: `${formatBytes(bps)}/s`,
      etaStr: bps > 0 && remaining > 0 ? formatDuration(remaining / bps) : '--:--',
      fileName: this.files[this.shownIndex]?.path ?? '',
      bytesDone: this.totalSent,
      totalBytes: this.totalSize,
      fileIndex: Math.min(this.shownIndex + 1, this.files.length),
      totalFiles: this.files.length,
      phase: this.phase,
    });
  }

  /** End with an error and tell the peer, who would otherwise wait forever. */
  private fail(message: string, reason: CancelReason = 'sender_error') {
    if (this.stopped) return;
    this.rtc.sendControl({ type: 'cancel', id: this.id, reason });
    this.teardown();
    this.cb.onError(message);
  }

  private teardown() {
    this.stopped = true;
    this.rtc.dataChannel.removeEventListener('bufferedamountlow', this.onMainRoom);
    this.blocks?.stop();
    this.lanes?.close();
    if (this.acceptTimer) { clearTimeout(this.acceptTimer); this.acceptTimer = null; }
    if (this.dataHandler) { this.rtc.offData(this.dataHandler); this.dataHandler = null; }
    if (this.closeHandler) { this.rtc.offClose(this.closeHandler); this.closeHandler = null; }
  }
}

// ════════════════════════════════════════════════════════════
//  Receiver
// ════════════════════════════════════════════════════════════

export interface ReceiverCallbacks {
  onRequest: (req: IncomingRequest) => void;
  onStats: (stats: TransferStats) => void;
  onDone: (fileCount: number) => void;
  onError: (message: string) => void;
  onCancelled: (message: string) => void;
  /** A finished file. The caller owns `url` from here on and revokes it when done. */
  onSaveReady: (item: SavedItem) => void;
}

export class FileReceiver {
  private rtc: WebRTCConnection;
  private cb: ReceiverCallbacks;

  private request: IncomingRequest | null = null;
  private activeId: string | null = null;
  private accepted = false;

  // Native filesystem targets (Chrome/Edge desktop)
  private outDirHandle: FileSystemDirectoryHandle | null = null;
  private singleFileHandle: FileSystemFileHandle | null = null;
  private writer: FileSystemWritableFileStream | null = null;

  // Buffered targets (everything else)
  private zip: ZipBuilder | null = null;
  private crc: Crc32 | null = null;
  private blobs: Blob[] = [];

  // Bytes of the current file that are not written or turned into a Blob yet
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private chunkBytes = 0;

  private currentName = '';
  private currentMime = '';
  private expectedSize = 0;
  private receivedSize = 0;
  private usedPaths = new Set<string>();
  private fileIndex = 0;
  private filesWritten = 0;
  private saveTarget: SaveTarget = 'download';

  private totalSize = 0;
  private totalReceived = 0;
  private phase: TransferPhase = 'waiting';

  private meter = new SpeedMeter();
  private lastEmit = 0;
  private queue: Promise<void> = Promise.resolve();
  private destroyed = false;

  // Only while a transfer is split into numbered blocks
  private lanes: LaneGroup | null = null;
  private order: BlockOrder<ArrayBuffer | Uint8Array<ArrayBuffer> | string> | null = null;
  private savedBlock = -1;
  private laneCounts: number[] = [];
  private lastAck = '';
  private ackTimer: ReturnType<typeof setInterval> | undefined;
  private closeHandler: (() => void) | null = null;

  constructor(rtc: WebRTCConnection, cb: ReceiverCallbacks) {
    this.rtc = rtc;
    this.cb = cb;
    this.closeHandler = () => { void this.handleLinkLost(); };
    this.rtc.onClose(this.closeHandler);
  }

  public handleData(data: ChunkData) {
    if (this.destroyed || this.takeLaneSignal(data)) return;
    if (!this.order || !this.takeBlock(data)) this.enqueue(() => this.processData(data));
  }

  /** Setting up a lane must not wait for data that is still being saved. */
  private takeLaneSignal(data: ChunkData): boolean {
    if (!this.lanes || typeof data !== 'string') return false;
    try {
      const msg = JSON.parse(data) as ControlMessage;
      if (msg.type !== 'lane_signal' || msg.id !== this.activeId || !msg.signal) return false;
      this.lanes.handleSignal(msg.lane ?? -1, msg.signal);
      return true;
    } catch {
      return false;
    }
  }

  /** Sorts a numbered block in, wherever it came from. False when it has no number. */
  private takeBlock(data: ChunkData): boolean {
    const order = this.order;
    if (!order) return true; // from a lane, after the transfer ended
    try {
      let ready;
      if (typeof data === 'string') {
        const { id, seq } = JSON.parse(data) as ControlMessage;
        if (id !== this.activeId || typeof seq !== 'number') return false;
        ready = order.take(seq, data);
      } else {
        const block = unpackBlock(data);
        ready = order.take(block.seq, block.data);
      }
      ready.forEach(({ seq, item }) => this.enqueue(async () => {
        if (this.order !== order) return; // left over from a transfer that ended
        await this.processData(item);
        if (this.order !== order) return;
        this.savedBlock = seq;
        if (seq % ACK_EVERY === 0) this.confirmBlocks();
      }));
    } catch (e) {
      if (e instanceof SyntaxError) return true;
      this.enqueue(() => Promise.reject(e));
    }
    return true;
  }

  private confirmBlocks() {
    if (!this.order) return;
    const ack = { type: 'blocks_ack', id: this.activeId, upTo: this.savedBlock, arrived: this.order.complete, counts: this.laneCounts };
    const text = JSON.stringify(ack);
    if (text === this.lastAck) return;
    this.lastAck = text;
    this.rtc.sendControl(ack);
  }

  /** Steps are chained so writes to disk stay strictly in order. */
  private enqueue(step: () => Promise<void>) {
    this.queue = this.queue
      .then(step)
      // Any failure while saving ends the transfer. Carrying on would hand the
      // user a file with a hole in it and report it as received.
      .catch(e => this.fail(e as Error));
  }

  private async processData(data: ChunkData | Uint8Array<ArrayBuffer>) {
    if (this.destroyed) return;
    if (typeof data !== 'string') {
      // Binary before an accept means a stale/unsolicited chunk — drop it.
      if (this.accepted) await this.writeChunk(data instanceof Uint8Array ? data : new Uint8Array(data));
      return;
    }

    let msg: ControlMessage;
    try { msg = JSON.parse(data) as ControlMessage; } catch { return; }

    switch (msg.type) {
      case 'transfer_req':
        this.onRequest(msg);
        return;
      case 'cancel':
        if (msg.id && msg.id === this.activeId) {
          const text = CANCEL_TEXT[msg.reason as CancelReason] ?? CANCEL_TEXT.sender_cancel;
          await this.abortWriting();
          this.resetTransfer();
          if (FAILURE_REASONS.includes(msg.reason ?? '')) this.cb.onError(text);
          else this.cb.onCancelled(text);
        }
        return;
      case 'file_start':
        if (this.guard(msg.id)) await this.onFileStart(msg);
        return;
      case 'file_done':
        if (this.guard(msg.id)) await this.onFileDone();
        return;
      case 'all_done':
        if (this.guard(msg.id)) this.onAllDone();
        return;
      default:
        // 'ready' / 'transfer_complete_ack' belong to our own outgoing transfer.
        return;
    }
  }

  private guard(id: string | undefined): boolean {
    return this.accepted && !!id && id === this.activeId;
  }

  private onRequest(msg: ControlMessage) {
    // One transfer at a time per peer — otherwise two file streams interleave
    // on the same channel and both land corrupted.
    if (this.activeId && this.accepted) {
      this.rtc.sendControl({ type: 'cancel', id: msg.id, reason: 'busy' });
      return;
    }

    this.resetTransfer();

    this.request = {
      id: msg.id ?? newTransferId(),
      totalFiles: msg.totalFiles ?? 0,
      totalSize: msg.totalSize ?? 0,
      files: Array.isArray(msg.files) ? msg.files : [],
      truncated: !!msg.truncated,
    };
    this.activeId = this.request.id;
    this.totalSize = this.request.totalSize;

    // Connect the lanes now, so they are ready by the time the user accepts.
    const lanes = Math.min(Number(msg.lanes) || 0, usableLanes());
    if (lanes > 0) {
      const id = this.request.id;
      this.lanes = new LaneGroup(lanes, {
        up: lane => this.rtc.sendControl({ type: 'lane_up', id, lane }),
        signal: (lane, signal) => this.rtc.sendControl({ type: 'lane_signal', id, lane, signal }),
        data: (lane, frame) => { this.laneCounts[lane]++; this.takeBlock(frame); },
      });
      this.laneCounts = Array(lanes).fill(0);
      this.lanes.start();
    }
    this.cb.onRequest(this.request);
  }

  public async accept(mode: SaveMode = 'auto') {
    const req = this.request;
    if (!req || this.accepted) return;

    const multiple = req.totalFiles > 1;
    let directory: FileSystemDirectoryHandle | null = null;
    let singleFile: FileSystemFileHandle | null = null;

    if (mode === 'auto' && supportsFileSystemAccess()) {
      const picker = window as unknown as FilePickerWindow;
      try {
        if (multiple && supportsDirectoryPicker() && picker.showDirectoryPicker) {
          directory = await picker.showDirectoryPicker({ mode: 'readwrite' });
        } else if (!multiple && picker.showSaveFilePicker) {
          singleFile = await picker.showSaveFilePicker({
            // Must be a bare file name — a folder transfer's "dir/file.txt" throws.
            suggestedName: baseName(req.files[0]?.name || 'download'),
          });
        }
      } catch {
        // Dismissed. Fall back to a download so the files still arrive.
      }
      // The sender may have cancelled, expired or dropped off while the dialog was
      // open. Accepting a request that is gone would leave the card waiting forever.
      if (this.request !== req || this.destroyed) return;
    }

    this.outDirHandle = directory;
    this.singleFileHandle = singleFile;
    if (directory || singleFile) this.saveTarget = 'disk';
    else if (multiple && mode !== 'separate') this.useZip();
    else this.saveTarget = 'download';

    this.accepted = true;
    this.phase = 'transferring';
    this.meter.reset();
    this.meter.push(0);
    this.emit(true);

    if (this.lanes) {
      this.order = new BlockOrder();
      this.ackTimer = setInterval(() => this.confirmBlocks(), ACK_INTERVAL);
    }
    this.rtc.sendControl({ type: 'ready', id: this.activeId, lanes: this.lanes?.count });
  }

  public decline() {
    if (!this.request) return;
    this.rtc.sendControl({ type: 'cancel', id: this.activeId, reason: 'declined' });
    this.resetTransfer();
  }

  /** Abort a transfer that is already running. */
  public async cancel(message = 'Transfer cancelled.') {
    if (!this.activeId) return;
    this.rtc.sendControl({ type: 'cancel', id: this.activeId, reason: 'receiver_cancel' });
    const writer = this.detachWriter();
    this.resetTransfer();
    this.cb.onCancelled(message);
    await writer?.abort().catch(() => {});
  }

  public destroy() {
    this.destroyed = true;
    if (this.closeHandler) { this.rtc.offClose(this.closeHandler); this.closeHandler = null; }
    this.stopBlocks();
    void this.abortWriting();
  }

  private async fail(error: Error) {
    console.error('Could not save the transfer:', error);
    if (!this.activeId || !this.accepted) return;
    this.rtc.sendControl({ type: 'cancel', id: this.activeId, reason: 'receiver_error' });
    const name = baseName(this.currentName);
    const isFull = error.name === 'QuotaExceededError';
    await this.abortWriting();
    this.resetTransfer();
    this.cb.onError(isFull
      ? 'There is not enough free space to save the files.'
      : `Could not save "${name}": ${error.message}`);
  }

  private async handleLinkLost() {
    const wasReceiving = this.accepted;
    const hadRequest = this.activeId !== null;
    const writer = this.detachWriter();
    this.resetTransfer();
    if (wasReceiving) this.cb.onError(LINK_LOST);
    else if (hadRequest) this.cb.onCancelled('The other device disconnected.');
    await writer?.abort().catch(() => {});
  }

  // ── Writing ───────────────────────────────────────────────

  private useZip() {
    this.saveTarget = 'zip';
    this.zip ??= new ZipBuilder();
  }

  private async onFileStart(msg: ControlMessage) {
    const wanted = sanitizePath(msg.name ?? 'file');
    this.currentName = wanted;
    this.currentMime = msg.mimeType || 'application/octet-stream';
    this.expectedSize = msg.size ?? 0;
    this.receivedSize = 0;
    this.fileIndex = typeof msg.index === 'number' ? msg.index : this.fileIndex;
    this.clearChunks();
    this.writer = null;

    if (this.outDirHandle || this.singleFileHandle) {
      try {
        const writer = await this.openWriter(wanted);
        // Cancelled while the file was being opened: nobody will close it later.
        if (!this.accepted) { await writer.abort().catch(() => {}); return; }
        this.writer = writer;
      } catch (e) {
        // Permission revoked or a name the disk refuses. This file has not started
        // yet, so it can still be delivered whole as a download instead.
        console.error('Cannot write to the chosen location, using a download:', e);
        this.outDirHandle = null;
        this.singleFileHandle = null;
        if ((this.request?.totalFiles ?? 1) > 1) this.useZip();
        else this.saveTarget = 'download';
      }
    }
    if (!this.writer) this.currentName = await this.freePath(wanted, async () => false);
    this.crc = this.zip && !this.writer ? new Crc32() : null;
    this.emit(true);
  }

  /** First variant of a name that neither this transfer nor the disk uses yet. */
  private async freePath(wanted: string, exists: (path: string) => Promise<boolean>): Promise<string> {
    for (let n = 0; ; n++) {
      const path = numberedPath(wanted, n);
      const key = path.toLowerCase(); // Windows and macOS ignore case in names
      if (this.usedPaths.has(key) || await exists(path)) continue;
      this.usedPaths.add(key);
      return path;
    }
  }

  private async openWriter(name: string): Promise<FileSystemWritableFileStream> {
    if (this.singleFileHandle) return await this.singleFileHandle.createWritable();

    const segments = name.split('/');
    let dir = this.outDirHandle!;
    for (const segment of segments.slice(0, -1)) {
      dir = await dir.getDirectoryHandle(segment, { create: true });
    }

    // Opening an existing file would replace it without asking, so take a new name.
    this.currentName = await this.freePath(name, async path => {
      try {
        await dir.getFileHandle(path.split('/').pop()!);
        return true;
      } catch (e) {
        if ((e as Error).name === 'NotFoundError') return false;
        if ((e as Error).name === 'TypeMismatchError') return true; // a folder has this name
        throw e;
      }
    });
    const handle = await dir.getFileHandle(this.currentName.split('/').pop()!, { create: true });
    return await handle.createWritable();
  }

  private async writeChunk(data: Uint8Array<ArrayBuffer>) {
    this.receivedSize += data.byteLength;
    this.totalReceived += data.byteLength;
    if (this.receivedSize > this.expectedSize) throw new Error('received more data than announced');

    this.crc?.update(data);
    this.chunks.push(data);
    this.chunkBytes += data.byteLength;
    if (this.chunkBytes >= (this.writer ? DISK_BATCH : MEMORY_BATCH)) await this.flushChunks();
    this.emit();
  }

  /** Move collected chunks out of script memory: to disk, or into a Blob. */
  private async flushChunks() {
    if (this.chunkBytes === 0) return;
    const batch = new Blob(this.chunks);
    this.clearChunks();
    if (this.writer) await this.writer.write(batch);
    else this.blobs.push(batch);
  }

  private clearChunks() {
    this.chunks = [];
    this.chunkBytes = 0;
  }

  private async onFileDone() {
    if (this.receivedSize !== this.expectedSize) {
      throw new Error(`only ${formatBytes(this.receivedSize)} of ${formatBytes(this.expectedSize)} arrived`);
    }
    await this.flushChunks();

    if (this.writer) {
      // The data only reaches its final place here, so a full disk shows up now.
      const writer = this.writer;
      await writer.close();
      this.writer = null;
    } else {
      const file = new Blob(this.blobs, { type: this.currentMime });
      this.blobs = [];
      if (this.zip && this.crc) this.zip.add(this.currentName, file, this.crc.value);
      else this.stageBlob(baseName(this.currentName), file);
    }
    this.filesWritten++;
  }

  private onAllDone() {
    const count = this.filesWritten;
    if (count !== this.request?.totalFiles) {
      throw new Error(`only ${count} of ${this.request?.totalFiles ?? 0} files arrived`);
    }

    if (this.zip) {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      this.stageBlob(`flux-${stamp}.zip`, this.zip.finish());
    }

    this.phase = 'done';
    this.emit(true);
    this.rtc.sendControl({ type: 'transfer_complete_ack', id: this.activeId });
    this.resetTransfer();
    this.cb.onDone(count);
  }

  // ── Saving to the browser ─────────────────────────────────

  private stageBlob(name: string, blob: Blob) {
    const url = URL.createObjectURL(blob);
    // Publish first: if the browser blocks the programmatic click (common on
    // iOS Safari) the user still has a real link to tap.
    this.cb.onSaveReady({ name, url, size: blob.size });
    this.triggerDownload(name, url);
  }

  private triggerDownload(name: string, url: string) {
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (e) {
      console.warn('Automatic download blocked, manual save available:', e);
    }
  }

  // ── Bookkeeping ───────────────────────────────────────────

  private detachWriter(): FileSystemWritableFileStream | null {
    const writer = this.writer;
    this.writer = null;
    return writer;
  }

  /** Discards the partial file; the browser never puts it at its final name. */
  private async abortWriting() {
    await this.detachWriter()?.abort().catch(() => {});
  }

  private stopBlocks() {
    clearInterval(this.ackTimer);
    this.lanes?.close();
    this.lanes = null;
    this.order = null;
    this.savedBlock = -1;
    this.laneCounts = [];
    this.lastAck = '';
  }

  /** Reset every per-transfer field. Skipping this made a second transfer
   *  report >100% progress and a nonsense ETA. */
  private resetTransfer() {
    this.stopBlocks();
    this.request = null;
    this.activeId = null;
    this.accepted = false;
    this.outDirHandle = null;
    this.singleFileHandle = null;
    this.writer = null;
    this.zip = null;
    this.crc = null;
    this.blobs = [];
    this.clearChunks();
    this.currentName = '';
    this.currentMime = '';
    this.expectedSize = 0;
    this.receivedSize = 0;
    this.usedPaths.clear();
    this.fileIndex = 0;
    this.filesWritten = 0;
    this.totalSize = 0;
    this.totalReceived = 0;
    this.saveTarget = 'download';
    this.phase = 'waiting';
    this.meter.reset();
  }

  private emit(force = false) {
    const now = Date.now();
    if (!force && now - this.lastEmit < 150) return;
    this.lastEmit = now;

    this.meter.push(this.totalReceived);
    const bps = this.meter.bytesPerSecond();
    const remaining = Math.max(0, this.totalSize - this.totalReceived);

    this.cb.onStats({
      progress: this.totalSize === 0
        ? (this.phase === 'done' ? 100 : 0)
        : Math.min(100, (this.totalReceived / this.totalSize) * 100),
      speedStr: `${formatBytes(bps)}/s`,
      etaStr: bps > 0 && remaining > 0 ? formatDuration(remaining / bps) : '--:--',
      fileName: this.currentName,
      bytesDone: this.totalReceived,
      totalBytes: this.totalSize,
      fileIndex: Math.min(this.fileIndex + 1, Math.max(1, this.request?.totalFiles ?? 1)),
      totalFiles: this.request?.totalFiles ?? 1,
      phase: this.phase,
      saveTarget: this.saveTarget,
    });
  }
}
