/* Generates icons/icon{16,48,128}.png — a cast glyph, drawn by hand so the
 * extension carries no binary blobs in source control. Run: node tools/make-icons.mjs */

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* Supersampled coverage of the glyph: a rounded screen outline with three
 * concentric arcs in the lower-left corner. Coordinates are 0..1. */
function coverage(u, v) {
  const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
    const dx = Math.max(x0 + r - x, 0, x - (x1 - r));
    const dy = Math.max(y0 + r - y, 0, y - (y1 - r));
    return Math.hypot(dx, dy) <= r && x >= x0 && x <= x1 && y >= y0 && y <= y1;
  };

  // Screen: outline only.
  const outer = inRoundRect(u, v, 0.06, 0.12, 0.94, 0.82, 0.09);
  const inner = inRoundRect(u, v, 0.14, 0.2, 0.86, 0.74, 0.05);
  if (outer && !inner) return 1;

  // Arcs + dot radiating from the lower-left corner of the screen.
  const cx = 0.2;
  const cy = 0.7;
  const d = Math.hypot(u - cx, v - cy);
  if (u >= cx - 0.02 && v <= cy + 0.02) {
    for (const r of [0.2, 0.33]) if (Math.abs(d - r) < 0.035) return 1;
  }
  if (d < 0.07) return 1;
  return 0;
}

const FG = [92, 124, 250]; // matches --accent

for (const size of [16, 48, 128]) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 4; // supersample factor
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          hits += coverage((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size);
        }
      }
      const a = Math.round((hits / (SS * SS)) * 255);
      const i = (y * size + x) * 4;
      rgba[i] = FG[0];
      rgba[i + 1] = FG[1];
      rgba[i + 2] = FG[2];
      rgba[i + 3] = a;
    }
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `icon${size}.png`), png(size, rgba));
  console.log(`icons/icon${size}.png`);
}
