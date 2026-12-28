import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';

async function appendBytes(file: Awaited<ReturnType<typeof open>>, size: number, value: number) {
  const block = Buffer.alloc(Math.min(size, 1024 * 1024), value);
  for (let left = size; left > 0; left -= block.length) await file.writeFile(block.subarray(0, Math.min(left, block.length)));
}

/** One printable page and an unreferenced data stream for a deterministic large original. */
export async function writeSyntheticArtworkPdf(path: string, dataBytes: number) {
  const file = await open(path, 'wx');
  let offset = 0;
  const offsets = [0];
  const write = async (text: string) => { await file.writeFile(text, 'ascii'); offset += Buffer.byteLength(text); };
  try {
    await write('%PDF-1.7\n');
    const artwork = '0.1 0.3 0.5 rg 30 40 340 200 re f\nBT /F1 14 Tf 1 1 1 rg 80 125 Td (DEV QA SYNTHETIC ARTWORK) Tj ET\n';
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 280] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${artwork.length} >>\nstream\n${artwork}endstream`,
    ];
    for (const object of objects) {
      offsets.push(offset);
      await write(`${offsets.length - 1} 0 obj\n${object}\nendobj\n`);
    }
    offsets.push(offset);
    await write(`6 0 obj\n<< /Length ${dataBytes} >>\nstream\n`);
    await appendBytes(file, dataBytes, 0x23);
    offset += dataBytes;
    await write('\nendstream\nendobj\n');
    const xref = offset;
    await write(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(value => `${String(value).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  } finally { await file.close(); }
}

export async function writeSyntheticArtworkTiff(path: string, width: number, height: number) {
  const tags = [[256, 4, width], [257, 4, height], [258, 3, 8], [259, 3, 1], [262, 3, 1], [273, 4, 0],
    [277, 3, 1], [278, 4, height], [279, 4, width * height], [284, 3, 1]];
  const header = Buffer.alloc(10 + tags.length * 12 + 4);
  header.write('II');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  header.writeUInt16LE(tags.length, 8);
  tags.forEach(([tag, type, value], index) => {
    const offset = 10 + index * 12;
    header.writeUInt16LE(tag, offset);
    header.writeUInt16LE(type, offset + 2);
    header.writeUInt32LE(1, offset + 4);
    header.writeUInt32LE(tag === 273 ? header.length : value, offset + 8);
  });
  const file = await open(path, 'wx');
  try { await file.writeFile(header); await appendBytes(file, width * height, 0x81); }
  finally { await file.close(); }
}

export async function hashArtworkFile(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
