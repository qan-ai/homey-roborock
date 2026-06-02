'use strict';

/**
 * Roborock "rr" map parser (the format returned by get_map_v1).
 * Port of the well-known RRMapParser block format. We only need the IMAGE block
 * (room/segment pixels) to render a coloured map and to map taps → segment id.
 */

const BLOCK_IMAGE = 2;
const BLOCK_ROBOT = 8;
const BLOCK_CHARGER = 1;

// Distinct room colours (cycled by segment id).
const PALETTE: number[][] = [
  [122, 184, 240], [255, 179, 102], [129, 199, 132], [240, 138, 138],
  [186, 156, 224], [128, 203, 196], [240, 200, 110], [167, 199, 231],
  [244, 162, 197], [160, 214, 180], [214, 188, 160], [150, 175, 220],
  [200, 160, 200], [170, 210, 200], [230, 170, 150], [180, 190, 210],
];

export interface ParsedMapRoom {
  id: number;
  cx: number; // centroid x in image pixels (display orientation)
  cy: number;
}
export interface ParsedMap {
  width: number;
  height: number;
  rgba: Buffer;
  rooms: ParsedMapRoom[];
  robot: { x: number; y: number } | null; // image pixels
  charger: { x: number; y: number } | null;
}

export function parseMap(buf: Buffer): ParsedMap {
  if (buf.length < 4 || buf.toString('latin1', 0, 2) !== 'rr') {
    throw new Error('Geen geldige Roborock-kaart (magic).');
  }
  const headerLen = buf.readUInt16LE(2);
  const dataLen = buf.readUInt32LE(4);
  const end = Math.min(buf.length, headerLen + dataLen);

  let img: { width: number; height: number; left: number; top: number; start: number; len: number } | null = null;
  let robotMm: { x: number; y: number } | null = null;
  let chargerMm: { x: number; y: number } | null = null;

  let offset = headerLen;
  while (offset + 8 <= end) {
    const type = buf.readUInt16LE(offset);
    const hlen = buf.readUInt16LE(offset + 2);
    const len = buf.readUInt32LE(offset + 4);
    if (hlen + len <= 0) break;

    if (type === BLOCK_IMAGE) {
      const g3 = hlen > 24 ? 4 : 0;
      const top = buf.readInt32LE(offset + 0x08 + g3);
      const left = buf.readInt32LE(offset + 0x0c + g3);
      const height = buf.readInt32LE(offset + 0x10 + g3);
      const width = buf.readInt32LE(offset + 0x14 + g3);
      img = { width, height, top, left, start: offset + 0x18 + g3, len };
    } else if (type === BLOCK_ROBOT) {
      robotMm = { x: buf.readUInt16LE(offset + 0x08), y: buf.readUInt16LE(offset + 0x0c) };
    } else if (type === BLOCK_CHARGER) {
      chargerMm = { x: buf.readUInt16LE(offset + 0x08), y: buf.readUInt16LE(offset + 0x0c) };
    }
    offset += hlen + len;
  }

  if (!img || img.width <= 0 || img.height <= 0) throw new Error('Geen IMAGE-blok in kaart.');
  const { width, height, left, top, start, len } = img;
  const rgba = Buffer.alloc(width * height * 4);
  const acc = new Map<number, { sx: number; sy: number; n: number }>();

  const count = Math.min(len, width * height);
  for (let i = 0; i < count; i++) {
    const val = buf.readUInt8(start + i);
    const kind = val & 0x07;
    const x = i % width;
    const yStored = Math.floor(i / width);
    const y = height - 1 - yStored; // Roborock stores bottom-up; flip for display
    const p = (y * width + x) * 4;

    if (kind === 0) {
      rgba[p + 3] = 0; // outside → transparent
      continue;
    }
    if (kind === 1) {
      rgba[p] = 60;
      rgba[p + 1] = 64;
      rgba[p + 2] = 78;
      rgba[p + 3] = 255; // wall
      continue;
    }
    // floor
    const s = (val & 248) >> 3;
    let col: number[];
    if (s === 0) {
      col = [205, 210, 218];
    } else {
      col = PALETTE[s % PALETTE.length];
      const a = acc.get(s) || { sx: 0, sy: 0, n: 0 };
      a.sx += x;
      a.sy += y;
      a.n++;
      acc.set(s, a);
    }
    rgba[p] = col[0];
    rgba[p + 1] = col[1];
    rgba[p + 2] = col[2];
    rgba[p + 3] = 255;
  }

  const rooms: ParsedMapRoom[] = [...acc.entries()].map(([id, a]) => ({
    id,
    cx: Math.round(a.sx / a.n),
    cy: Math.round(a.sy / a.n),
  }));

  // robot/charger mm → image pixels (resolution 50mm/px), relative to crop, Y flipped
  const toPixel = (mm: { x: number; y: number } | null): { x: number; y: number } | null => {
    if (!mm) return null;
    const px = Math.round(mm.x / 50) - left;
    const pyStored = Math.round(mm.y / 50) - top;
    return { x: px, y: height - 1 - pyStored };
  };

  return { width, height, rgba, rooms, robot: toPixel(robotMm), charger: toPixel(chargerMm) };
}
