#!/usr/bin/env node
/**
 * Generates the committed Tauri icon assets from a tiny deterministic drawing.
 *
 * The binary icons are checked in so packaging never needs this script; it
 * exists so they are reproducible instead of opaque blobs. Pure Node (zlib +
 * CRC32) — no image dependency, no network.
 *
 *   node icons/generate-icons.mjs
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";

const OUT_DIR = path.join(import.meta.dirname);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encodes RGBA pixels as a PNG (color type 6, no interlacing). */
function encodePng(size, pixels) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // One filter byte (0 = none) before each scanline.
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    pixels.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Supersampled coverage of the "K" glyph, so small sizes stay crisp. */
function drawIcon(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const samples = 4;
  const background = [0x1d, 0x1d, 0x1f];
  const accent = [0xf5, 0xf5, 0xf7];
  const radius = size * 0.22;

  // A rounded square plus a bold "K": a vertical stem and two diagonals.
  const stem = { x0: 0.3, x1: 0.4, y0: 0.24, y1: 0.76 };
  const upper = { x0: 0.42, y0: 0.24, x1: 0.7, y1: 0.5 };
  const lower = { x0: 0.42, y0: 0.5, x1: 0.7, y1: 0.76 };

  const inRoundedSquare = (x, y) => {
    const inset = size - radius;
    if (x >= radius && x <= inset && y >= 0 && y <= size) return true;
    if (y >= radius && y <= inset && x >= 0 && x <= size) return true;
    for (const [cx, cy] of [
      [radius, radius],
      [inset, radius],
      [radius, inset],
      [inset, inset],
    ]) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) return true;
    }
    return false;
  };

  const inBox = (x, y, box) =>
    x >= box.x0 * size &&
    x <= box.x1 * size &&
    y >= box.y0 * size &&
    y <= box.y1 * size;

  const distanceToSegment = (px, py, x0, y0, x1, y1) => {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared === 0 ? 0 : ((px - x0) * dx + (py - y0) * dy) / lengthSquared;
    const clamped = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x0 + clamped * dx), py - (y0 + clamped * dy));
  };

  const stroke = size * 0.085;
  const inGlyph = (x, y) => {
    if (inBox(x, y, stem)) return true;
    const upperStart = [0.44 * size, 0.5 * size];
    const lowerStart = [0.44 * size, 0.5 * size];
    if (
      distanceToSegment(x, y, ...upperStart, 0.68 * size, 0.27 * size) <= stroke / 2
    ) {
      return true;
    }
    return (
      distanceToSegment(x, y, ...lowerStart, 0.68 * size, 0.73 * size) <= stroke / 2
    );
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let covered = 0;
      let glyph = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const px = x + (sx + 0.5) / samples;
          const py = y + (sy + 0.5) / samples;
          if (inRoundedSquare(px, py)) covered += 1;
          if (inGlyph(px, py)) glyph += 1;
        }
      }
      const alpha = covered / (samples * samples);
      const mix = glyph / (samples * samples);
      const offset = (y * size + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const base = background[channel];
        const ink = accent[channel];
        pixels[offset + channel] = Math.round(base + (ink - base) * mix);
      }
      pixels[offset + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
}

/** Builds a macOS `.icns` from PNG payloads (each chunk is a PNG). */
function encodeIcns(entries) {
  const chunks = entries.map(({ type, png }) => {
    const header = Buffer.alloc(8);
    header.write(type, 0, "ascii");
    header.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([header, png]);
  });
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

/** Builds a Windows `.ico` whose entries are PNG-compressed images. */
function encodeIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const directory = Buffer.alloc(16 * entries.length);
  let offset = 6 + directory.length;
  entries.forEach(({ size, png }, index) => {
    const entry = index * 16;
    directory[entry] = size >= 256 ? 0 : size;
    directory[entry + 1] = size >= 256 ? 0 : size;
    directory[entry + 2] = 0;
    directory[entry + 3] = 0;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, directory, ...entries.map((entry) => entry.png)]);
}

const pngCache = new Map();
function png(size) {
  if (!pngCache.has(size)) pngCache.set(size, encodePng(size, drawIcon(size)));
  return pngCache.get(size);
}

await mkdir(OUT_DIR, { recursive: true });
const files = new Map([
  ["32x32.png", png(32)],
  ["128x128.png", png(128)],
  ["128x128@2x.png", png(256)],
  ["icon.png", png(512)],
  ["Square30x30Logo.png", png(30)],
  ["Square44x44Logo.png", png(44)],
  ["Square71x71Logo.png", png(71)],
  ["Square89x89Logo.png", png(89)],
  ["Square107x107Logo.png", png(107)],
  ["Square142x142Logo.png", png(142)],
  ["Square150x150Logo.png", png(150)],
  ["Square284x284Logo.png", png(284)],
  ["Square310x310Logo.png", png(310)],
  ["StoreLogo.png", png(50)],
  [
    "icon.icns",
    encodeIcns([
      { type: "icp4", png: png(16) },
      { type: "icp5", png: png(32) },
      { type: "icp6", png: png(64) },
      { type: "ic07", png: png(128) },
      { type: "ic08", png: png(256) },
      { type: "ic09", png: png(512) },
      { type: "ic10", png: png(1024) },
      { type: "ic11", png: png(32) },
      { type: "ic12", png: png(64) },
      { type: "ic13", png: png(256) },
      { type: "ic14", png: png(512) },
    ]),
  ],
  [
    "icon.ico",
    encodeIco([
      { size: 16, png: png(16) },
      { size: 32, png: png(32) },
      { size: 48, png: png(48) },
      { size: 128, png: png(128) },
      { size: 256, png: png(256) },
    ]),
  ],
]);

for (const [name, bytes] of files) {
  await writeFile(path.join(OUT_DIR, name), bytes);
  console.log(`wrote icons/${name} (${bytes.length} bytes)`);
}
