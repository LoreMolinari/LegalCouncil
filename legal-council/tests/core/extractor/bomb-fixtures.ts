// Decompression bombs for extractor tests: small inputs that inflate to far more than they claim.
/** Writes DEFLATE bits: header fields LSB first, Huffman codes MSB first. */
class BitWriter {
  private readonly bytes: Uint8Array;
  private bit = 0;

  constructor(capacityBits: number) {
    this.bytes = new Uint8Array(Math.ceil(capacityBits / 8));
  }

  value(value: number, length: number): void {
    for (let i = 0; i < length; i++) this.one((value >> i) & 1);
  }

  /** A fixed-Huffman literal byte. */
  literal(byte: number): void {
    if (byte < 144) this.code(0x30 + byte, 8);
    else this.code(0x190 + byte - 144, 9);
  }

  code(code: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.one((code >> i) & 1);
  }

  done(): Buffer {
    return Buffer.from(this.bytes.subarray(0, Math.ceil(this.bit / 8)));
  }

  private one(bit: number): void {
    if (bit) this.bytes[this.bit >> 3]! |= 1 << (this.bit & 7);
    this.bit++;
  }
}

interface Framing {
  /** Literal text before the run. */
  prefix?: string;
  /** Literal text after the run. */
  suffix?: string;
}

/**
 * Raw DEFLATE data inflating to about `outputBytes` copies of `byte`, between optional literal
 * text: one fixed-Huffman block of literals and length-258 copies from 1 byte back, 13 bits each.
 * No stored blocks, so a decoder has to run through all of it.
 */
export function rawDeflateBomb(outputBytes: number, byte = 0, framing: Framing = {}): Buffer {
  const prefix = Buffer.from(framing.prefix ?? '', 'latin1');
  const suffix = Buffer.from(framing.suffix ?? '', 'latin1');
  const matches = Math.ceil(outputBytes / 258);
  const out = new BitWriter(3 + 9 * (1 + prefix.length + suffix.length) + matches * 13 + 7);
  out.value(1, 1); // BFINAL
  out.value(1, 2); // fixed Huffman
  for (const literal of [...prefix, byte]) out.literal(literal);
  for (let i = 0; i < matches; i++) {
    out.code(0xc5, 8); // length 258
    out.code(0, 5); // distance 1
  }
  for (const literal of suffix) out.literal(literal);
  out.code(0, 7); // end of block
  return out.done();
}

/** The same bomb in the zlib wrapper a PDF FlateDecode stream uses (the checksum is not checked). */
export function zlibDeflateBomb(outputBytes: number, byte = 0, framing: Framing = {}): Buffer {
  return Buffer.concat([
    Buffer.from([0x78, 0x9c]),
    rawDeflateBomb(outputBytes, byte, framing),
    Buffer.alloc(4),
  ]);
}

interface ZipEntry {
  name: string;
  /** Stored as-is with method 8 (deflate). */
  deflated: Buffer;
  /** The uncompressed size written in both headers. */
  claimedSize: number;
}

/** A ZIP archive built by hand, so entries can repeat a name or lie about their size. */
export function zipOf(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(entry.deflated.length, 18);
    local.writeUInt32LE(entry.claimedSize, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(entry.deflated.length, 20);
    central.writeUInt32LE(entry.claimedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, entry.deflated);
    centrals.push(central, name);
    offset += local.length + name.length + entry.deflated.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
