// Pixel size of a PNG or JPEG from its own bytes, without starting ffprobe.
//
// Every command compiles the edit first, and each image without a `size:` started one ffprobe, one
// after another. This answers only for whole files (they end the way their format ends) of a kind
// ffmpeg decodes, where ffprobe says the same. For anything else it returns undefined: ask ffprobe.

import fs from 'node:fs';

const PNG_START = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // signature + the start of IHDR
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex'); // the whole IEND chunk
const MAX_SIDE = 16000; // ffmpeg turns down pictures not far above this, so larger ones are its call

const size = (w: number, h: number): [number, number] | undefined => (w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE ? [w, h] : undefined);

export function imageSize(file: string): [number, number] | undefined {
  if (file.includes('%')) return undefined; // ffprobe reads a%d.png as a numbered sequence, not as a name
  let fd: number | undefined;
  try {
    const f = (fd = fs.openSync(file, 'r'));
    const read = (at: number, n: number) => {
      const b = Buffer.alloc(n);
      return b.subarray(0, fs.readSync(f, b, 0, n, at));
    };
    const start = read(0, 24);
    const end = read(Math.max(0, fs.fstatSync(f).size - 12), 12);
    if (start.subarray(0, 16).equals(PNG_START) && end.equals(PNG_END)) return size(start.readUInt32BE(16), start.readUInt32BE(20));
    if (start.readUInt16BE(0) !== 0xffd8 || end.readUInt16BE(10) !== 0xffd9) return undefined;
    // JPEG: step over the segments (an EXIF thumbnail sits inside one) to the frame header.
    for (let at = 2; ; ) {
      const m = read(at, 9);
      const marker = m.readUInt16BE(0);
      if (marker >= 0xffc0 && marker <= 0xffc2) return size(m.readUInt16BE(7), m.readUInt16BE(5)); // baseline, extended, progressive
      if (!(marker >= 0xffe0 && marker <= 0xffef) && ![0xffc4, 0xffdb, 0xffdd, 0xfffe].includes(marker)) return undefined; // arithmetic-coded, damaged, odd
      at += 2 + m.readUInt16BE(2);
    }
  } catch {
    return undefined; // missing, unreadable or too short
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
