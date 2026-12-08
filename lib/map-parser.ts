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
export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}
export interface ParsedMap {
  width: number;
  height: number;
  rgba: Buffer;
  rooms: ParsedMapRoom[];
  robot: { x: number; y: number } | null; // image pixels
  charger: { x: number; y: number } | null;
  roomBounds: Bounds | null; // bbox of segmented floor (rooms), display orientation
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
  let rMinX = width, rMinY = height, rMaxX = -1, rMaxY = -1;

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
      if (x < rMinX) rMinX = x;
      if (x > rMaxX) rMaxX = x;
      if (y < rMinY) rMinY = y;
      if (y > rMaxY) rMaxY = y;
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

  const roomBounds: Bounds | null =
    rMaxX >= rMinX && rMaxY >= rMinY ? { minX: rMinX, minY: rMinY, maxX: rMaxX, maxY: rMaxY } : null;

  return { width, height, rgba, rooms, robot: toPixel(robotMm), charger: toPixel(chargerMm), roomBounds };
}

/**
 * Crop a parsed map to the bounding box of its non-transparent (mapped) pixels,
 * so a map with lots of empty grid around it still fills the widget. Room/robot/
 * charger coordinates are shifted to match the new origin.
 */
export function cropToContent(m: ParsedMap, pad = 12): ParsedMap {
  const { width, height, rgba } = m;
  const alpha = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && rgba[(y * width + x) * 4 + 3] !== 0;

  // Bounding box of all SCANNED pixels (floor + walls), excluding isolated sensor
  // noise: a pixel only counts if it has enough non-transparent neighbours. This
  // never clips real (even unsegmented/grey) floor, but drops stray far-off specks.
  const dense = (x: number, y: number) => {
    let n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if ((dx || dy) && alpha(x + dx, y + dy)) n++;
      }
    }
    return n >= 3;
  };

  let minX = width, minY = height, maxX = -1, maxY = -1;
  const grow = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha(x, y) && dense(x, y)) grow(x, y);
    }
  }
  if (maxX < minX || maxY < minY) {
    // Nothing dense (tiny map) — fall back to any non-transparent pixel.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (alpha(x, y)) grow(x, y);
    }
    if (maxX < minX || maxY < minY) return m;
  }

  // Make sure segmented rooms, robot and dock are always inside the crop.
  const pts: ({ x: number; y: number } | null)[] = [m.robot, m.charger];
  if (m.roomBounds) {
    grow(m.roomBounds.minX, m.roomBounds.minY);
    grow(m.roomBounds.maxX, m.roomBounds.maxY);
  }
  for (const p of pts) {
    if (p && p.x >= 0 && p.y >= 0 && p.x < width && p.y < height) grow(p.x, p.y);
  }

  // Crop ~10% less than the tight box: give back 10% of what we'd cut on each
  // side (with a small minimum margin). Safer — a little extra border beats
  // clipping a room.
  const give = (cut: number) => Math.max(pad, Math.round(cut * 0.1));
  minX = Math.max(0, minX - give(minX));
  minY = Math.max(0, minY - give(minY));
  maxX = Math.min(width - 1, maxX + give(width - 1 - maxX));
  maxY = Math.min(height - 1, maxY + give(height - 1 - maxY));

  // Zoom limiter: never keep less than MIN_KEEP of the original in a dimension,
  // so a small/partly-scanned map isn't blown up into a blurry close-up. Expand
  // the window symmetrically around the content centre when it's too tight.
  const MIN_KEEP = 0.7;
  const expand = (lo: number, hi: number, size: number): [number, number] => {
    const want = Math.round(size * MIN_KEEP);
    if (hi - lo + 1 >= want) return [lo, hi];
    const c = (lo + hi) / 2;
    let nlo = Math.max(0, Math.round(c - want / 2));
    let nhi = Math.min(size - 1, nlo + want - 1);
    nlo = Math.max(0, nhi - want + 1);
    return [nlo, nhi];
  };
  [minX, maxX] = expand(minX, maxX, width);
  [minY, maxY] = expand(minY, maxY, height);

  const nw = maxX - minX + 1;
  const nh = maxY - minY + 1;

  const out = Buffer.alloc(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const srcStart = ((y + minY) * width + minX) * 4;
    rgba.copy(out, y * nw * 4, srcStart, srcStart + nw * 4);
  }
  const shift = (p: { x: number; y: number } | null) =>
    p ? { x: p.x - minX, y: p.y - minY } : null;

  return {
    width: nw,
    height: nh,
    rgba: out,
    rooms: m.rooms.map((r) => ({ id: r.id, cx: r.cx - minX, cy: r.cy - minY })),
    robot: shift(m.robot),
    charger: shift(m.charger),
    roomBounds: null,
  };
}
