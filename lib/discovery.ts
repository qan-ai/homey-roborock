'use strict';

/**
 * Local discovery: Roborock vacuums periodically broadcast their presence on
 * UDP 58866. The payload is AES-ECB encrypted with a fixed broadcast token and
 * contains the device id (duid) + IP. Lets us resolve / recover a vacuum's LAN
 * IP without the cloud. Port of python-roborock's BroadcastParser.
 *
 * Dependency-free: Node's built-in `dgram` + `crypto` + `zlib`.
 */

import * as dgram from 'dgram';
import * as crypto from 'crypto';

import { BROADCAST_TOKEN } from './message';

const BROADCAST_PORT = 58866;
const VERSION = Buffer.from('1.0');

function decryptBroadcast(enc: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', Buffer.from(BROADCAST_TOKEN, 'utf8'), null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

/** Parse a single broadcast datagram → its JSON payload (or null). */
function parseBroadcast(data: Buffer): any | null {
  // "1.0"(3) seq(4) protocol(2) payloadLen(2) payload crc(4)
  if (data.length < 3 + 4 + 2 + 2 + 4) return null;
  if (!data.subarray(0, 3).equals(VERSION)) return null;
  const payloadLen = data.readUInt16BE(9);
  const enc = data.subarray(11, 11 + payloadLen);
  try {
    const plain = decryptBroadcast(enc);
    return JSON.parse(plain.toString());
  } catch {
    return null;
  }
}

/**
 * Listen for broadcasts for `timeoutMs` and return a map of duid → ip.
 * Best-effort: resolves with whatever was seen when the timer fires.
 */
export function discoverIps(timeoutMs = 6000): Promise<Map<string, string>> {
  return new Promise((resolve) => {
    const found = new Map<string, string>();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      resolve(found);
    };

    sock.on('error', () => finish());
    sock.on('message', (msg) => {
      const obj = parseBroadcast(msg);
      if (obj && obj.duid && obj.ip) found.set(obj.duid, obj.ip);
    });
    try {
      sock.bind(BROADCAST_PORT, () => {
        try {
          sock.setBroadcast(true);
        } catch {
          /* ignore */
        }
      });
    } catch {
      finish();
      return;
    }
    setTimeout(finish, timeoutMs);
  });
}
