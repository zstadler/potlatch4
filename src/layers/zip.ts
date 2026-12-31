/** A file in a zip file. */
export interface ZipEntry {
  name: string;
  /** Size once unpacked, in bytes. */
  size: number;
  read: () => Promise<Uint8Array<ArrayBuffer>>;
}

/** Whether a file starts as a zip file does. */
export function isZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
}

/** Fail since a zip file is not as it should be. */
function broken(): never {
  throw new Error('The zip file is broken');
}

/** Unpack data packed with the "deflate" method. */
async function inflate(packed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files in a zip file, from the list at its end. */
export function zipEntries(bytes: Uint8Array<ArrayBuffer>): ZipEntry[] {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && data.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) broken();
  const entries: ZipEntry[] = [];
  let at = data.getUint32(end + 16, true);
  for (let i = data.getUint16(end + 10, true); i > 0; i--) {
    if (at + 46 > end || data.getUint32(at, true) !== 0x02014b50) broken();
    const encrypted = (data.getUint16(at + 8, true) & 1) === 1;
    const method = data.getUint16(at + 10, true);
    const packedSize = data.getUint32(at + 20, true);
    const size = data.getUint32(at + 24, true);
    const nameLength = data.getUint16(at + 28, true);
    const start = data.getUint32(at + 42, true);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      size,
      read: async () => {
        if (encrypted) throw new Error('The zip file has a password');
        if (method !== 0 && method !== 8) throw new Error('The zip file is packed in a way that is not supported');
        if (start + 30 > end) return broken();
        const from = start + 30 + data.getUint16(start + 26, true) + data.getUint16(start + 28, true);
        const packed = bytes.subarray(from, from + packedSize);
        return method === 0 ? packed : inflate(packed).catch(broken);
      }
    });
    at += 46 + nameLength + data.getUint16(at + 30, true) + data.getUint16(at + 32, true);
  }
  return entries;
}
