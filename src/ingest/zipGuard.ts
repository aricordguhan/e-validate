// Checks an .xlsx (a zip archive) before it is parsed. A small file can unpack to gigabytes (a "zip bomb"),
// so the sizes are read from the central directory first, without unpacking anything.
// Limits: the unpacked total, and the compression ratio (a real spreadsheet compresses well below 100:1).
const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
export const MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
export const MAX_RATIO = 100;

export type ZipCheck =
  { ok: true } | { ok: false; reason: 'not_zip' | 'too_large' | 'ratio' | 'unsupported' };

export function checkZip(buffer: Buffer): ZipCheck {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== LOCAL_SIGNATURE)
    return { ok: false, reason: 'not_zip' };

  // The end-of-central-directory record is within the last 64 KB + 22 bytes (the optional comment).
  const start = Math.max(0, buffer.length - (0xffff + 22));
  let end = -1;
  for (let at = buffer.length - 22; at >= start; at -= 1) {
    if (buffer.readUInt32LE(at) === END_SIGNATURE) {
      end = at;
      break;
    }
  }
  if (end < 0) return { ok: false, reason: 'not_zip' };

  const entries = buffer.readUInt16LE(end + 10);
  const directoryOffset = buffer.readUInt32LE(end + 16);
  // ZIP64 archives (marked by 0xFFFF / 0xFFFFFFFF) are not needed for spreadsheets: refused.
  if (entries === 0xffff || directoryOffset === 0xffffffff) return { ok: false, reason: 'unsupported' };

  let at = directoryOffset;
  let unpacked = 0;
  let packed = 0;
  for (let i = 0; i < entries; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL_SIGNATURE)
      return { ok: false, reason: 'not_zip' };
    const compressed = buffer.readUInt32LE(at + 20);
    const uncompressed = buffer.readUInt32LE(at + 24);
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) return { ok: false, reason: 'unsupported' };
    unpacked += uncompressed;
    packed += compressed;
    if (unpacked > MAX_UNPACKED_BYTES) return { ok: false, reason: 'too_large' };
    at += 46 + buffer.readUInt16LE(at + 28) + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  if (unpacked > 0 && unpacked / Math.max(packed, 1) > MAX_RATIO) return { ok: false, reason: 'ratio' };
  return { ok: true };
}
