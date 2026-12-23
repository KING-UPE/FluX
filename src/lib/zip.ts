/**
 * Minimal ZIP writer for files that are already Blobs.
 *
 * Entries are stored, not compressed: photos and videos do not shrink, and the
 * archive can then be assembled from references to the original Blobs. Nothing is
 * read back into memory, which is what used to crash phones on larger transfers.
 * Archives past 4 GB or 65,535 files switch to ZIP64 on their own.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Checksum that can be fed chunk by chunk while a file is still arriving. */
export class Crc32 {
  private state = 0xffffffff;

  update(bytes: Uint8Array) {
    let c = this.state;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    this.state = c;
  }

  get value(): number {
    return (this.state ^ 0xffffffff) >>> 0;
  }
}

/** Little-endian record builder. */
class Bytes {
  private data: number[] = [];

  u16(n: number) { this.data.push(n & 0xff, (n >>> 8) & 0xff); return this; }
  u32(n: number) { return this.u16(n & 0xffff).u16(Math.floor(n / 0x10000) & 0xffff); }
  u64(n: number) { return this.u32(n % 0x100000000).u32(Math.floor(n / 0x100000000)); }
  done() { return new Uint8Array(this.data); }
}

interface ZipEntry {
  name: Uint8Array<ArrayBuffer>;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;
const UTF8_NAMES = 0x0800;

export class ZipBuilder {
  private parts: BlobPart[] = [];
  private entries: ZipEntry[] = [];
  private offset = 0;

  /** @param zip64From size at which the ZIP64 fields are needed (lowered in tests) */
  constructor(private zip64From = MAX_U32) {}

  add(path: string, content: Blob, crc: number, modified = new Date()) {
    const entry: ZipEntry = {
      name: new TextEncoder().encode(path),
      crc,
      size: content.size,
      offset: this.offset,
      time: (modified.getHours() << 11) | (modified.getMinutes() << 5) | (modified.getSeconds() >> 1),
      date: ((Math.max(1980, modified.getFullYear()) - 1980) << 9) | ((modified.getMonth() + 1) << 5) | modified.getDate(),
    };
    this.entries.push(entry);

    const big = entry.size >= this.zip64From;
    const extra = big ? new Bytes().u16(1).u16(16).u64(entry.size).u64(entry.size).done() : new Uint8Array();
    const header = new Bytes().u32(0x04034b50).u16(big ? 45 : 20).u16(UTF8_NAMES).u16(0)
      .u16(entry.time).u16(entry.date).u32(entry.crc)
      .u32(big ? MAX_U32 : entry.size).u32(big ? MAX_U32 : entry.size)
      .u16(entry.name.length).u16(extra.length).done();

    this.parts.push(header, entry.name, extra, content);
    this.offset += header.length + entry.name.length + extra.length + content.size;
  }

  finish(): Blob {
    const start = this.offset;
    let size = 0;

    for (const e of this.entries) {
      const bigSize = e.size >= this.zip64From;
      const bigOffset = e.offset >= this.zip64From;
      const fields = new Bytes();
      if (bigSize) fields.u64(e.size).u64(e.size);
      if (bigOffset) fields.u64(e.offset);
      const body = fields.done();
      const extraHeader = body.length ? new Bytes().u16(1).u16(body.length).done() : new Uint8Array();
      const extraLength = extraHeader.length + body.length;
      const version = extraLength ? 45 : 20;

      const record = new Bytes().u32(0x02014b50).u16(version).u16(version).u16(UTF8_NAMES).u16(0)
        .u16(e.time).u16(e.date).u32(e.crc)
        .u32(bigSize ? MAX_U32 : e.size).u32(bigSize ? MAX_U32 : e.size)
        .u16(e.name.length).u16(extraLength).u16(0).u16(0).u16(0).u32(0)
        .u32(bigOffset ? MAX_U32 : e.offset).done();

      this.parts.push(record, e.name, extraHeader, body);
      size += record.length + e.name.length + extraLength;
    }

    const count = this.entries.length;
    if (count >= MAX_U16 || start >= this.zip64From || size >= this.zip64From) {
      this.parts.push(
        new Bytes().u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0)
          .u64(count).u64(count).u64(size).u64(start).done(),
        new Bytes().u32(0x07064b50).u32(0).u64(start + size).u32(1).done()
      );
      this.parts.push(new Bytes().u32(0x06054b50).u16(0).u16(0).u16(MAX_U16).u16(MAX_U16)
        .u32(MAX_U32).u32(MAX_U32).u16(0).done());
    } else {
      this.parts.push(new Bytes().u32(0x06054b50).u16(0).u16(0).u16(count).u16(count)
        .u32(size).u32(start).u16(0).done());
    }
    return new Blob(this.parts, { type: 'application/zip' });
  }
}
