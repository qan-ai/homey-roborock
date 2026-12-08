'use strict';

import { promises as fs } from 'fs';
import * as path from 'path';

/** One cached, render-ready map (same shape the widget already consumes). */
export interface CachedMap {
  png: string;
  width: number;
  height: number;
  rooms: { id: number; cx: number; cy: number; name: string }[];
  robot: { x: number; y: number } | null;
  updatedAt: number; // epoch ms
}

// Homey Pro exposes a persistent, writable per-app dir at /userdata.
// Fall back to the OS temp dir if that ever isn't writable (e.g. tests).
const DIRS = ['/userdata/maps', path.join(require('os').tmpdir(), 'rr-maps')];

let baseDir: string | null = null;
async function dir(): Promise<string> {
  if (baseDir) return baseDir;
  for (const d of DIRS) {
    try {
      await fs.mkdir(d, { recursive: true });
      baseDir = d;
      return d;
    } catch {
      /* try next */
    }
  }
  throw new Error('Geen schrijfbare cache-map gevonden.');
}

/** `active` for the live/active map, or a numeric mapFlag for a saved floor. */
function fileFor(duid: string, flag: number | 'active'): string {
  const safe = duid.replace(/[^a-z0-9_-]/gi, '_');
  return `map-${safe}-${flag}.json`;
}

export async function writeCachedMap(
  duid: string,
  flag: number | 'active',
  map: CachedMap,
): Promise<void> {
  const d = await dir();
  await fs.writeFile(path.join(d, fileFor(duid, flag)), JSON.stringify(map));
}

export async function readCachedMap(
  duid: string,
  flag: number | 'active',
): Promise<CachedMap | null> {
  try {
    const d = await dir();
    const raw = await fs.readFile(path.join(d, fileFor(duid, flag)), 'utf8');
    return JSON.parse(raw) as CachedMap;
  } catch {
    return null;
  }
}
