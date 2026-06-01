'use strict';

/**
 * Roborock local wire-protocol (TCP 58867) — TypeScript port of python-roborock's
 * protocol.py / roborock_message.py.
 *
 * Frame layout (big-endian), optionally preceded by a 4-byte length prefix:
 *
 *   [uint32 prefix]?           length of (header..payload + crc), present on the wire
 *   "1.0"        (3 bytes)
 *   seq          uint32
 *   random       uint32
 *   timestamp    uint32
 *   protocol     uint16        0=hello 2=ping 4=rpc-request 5=rpc-response
 *   payloadLen   uint16        (only when a payload is present)
 *   payload      AES-128-ECB(PKCS7)   key = md5(encodeTimestamp(ts) + localKey + SALT)
 *   crc32        uint32        over "1.0"..payload
 *
 * Dependency-free: Node's built-in `crypto` + `zlib`.
 */

import * as crypto from 'crypto';
import * as zlib from 'zlib';

export const SALT = 'TXdfu$jyZ#TZHsg4';
export const BROADCAST_TOKEN = 'qWKYcdQWrbm9hPqe';

const VERSION = Buffer.from('1.0');
const HEADER_LEN = 17; // "1.0"(3) + seq(4) + random(4) + timestamp(4) + protocol(2)

export const MessageProtocol = {
  HELLO_REQUEST: 0,
  HELLO_RESPONSE: 1,
  PING_REQUEST: 2,
  PING_RESPONSE: 3,
  GENERAL_REQUEST: 4,
  GENERAL_RESPONSE: 5,
} as const;

export interface RoborockMessage {
  protocol: number;
  payload: Buffer | null;
  seq: number;
  random: number;
  timestamp: number;
  version: Buffer;
}

export function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function makeMessage(
  protocol: number,
  payload: Buffer | null,
  opts: Partial<Pick<RoborockMessage, 'seq' | 'random' | 'timestamp'>> = {},
): RoborockMessage {
  return {
    protocol,
    payload,
    seq: opts.seq ?? randInt(100000, 999999),
    random: opts.random ?? randInt(10000, 99999),
    timestamp: opts.timestamp ?? Math.floor(Date.now() / 1000),
    version: VERSION,
  };
}

/** Re-orders the zero-padded hex timestamp by the fixed index permutation. */
export function encodeTimestamp(ts: number): Buffer {
  const hex = (ts >>> 0).toString(16).padStart(8, '0');
  const order = [5, 6, 3, 7, 1, 2, 0, 4];
  return Buffer.from(order.map((i) => hex[i]).join(''));
}

/** AES key for a message: md5(encodeTimestamp(ts) + localKey + SALT). */
export function deriveKey(ts: number, localKey: string): Buffer {
  return crypto
    .createHash('md5')
    .update(Buffer.concat([encodeTimestamp(ts), Buffer.from(localKey, 'utf8'), Buffer.from(SALT, 'utf8')]))
    .digest();
}

function encryptEcb(plain: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plain), cipher.final()]);
}

function decryptEcb(enc: Buffer, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(enc), decipher.final()]);
}

function crc32(buf: Buffer): number {
  return (zlib as any).crc32(buf) >>> 0;
}

/** Build the on-wire bytes for one message (with the 4-byte length prefix). */
export function buildMessage(msg: RoborockMessage, localKey: string, prefixed = true): Buffer {
  const head = Buffer.alloc(HEADER_LEN);
  VERSION.copy(head, 0);
  head.writeUInt32BE(msg.seq >>> 0, 3);
  head.writeUInt32BE(msg.random >>> 0, 7);
  head.writeUInt32BE(msg.timestamp >>> 0, 11);
  head.writeUInt16BE(msg.protocol & 0xffff, 15);

  let body: Buffer;
  if (msg.payload && msg.payload.length > 0) {
    const enc = encryptEcb(msg.payload, deriveKey(msg.timestamp, localKey));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(enc.length, 0);
    body = Buffer.concat([head, len, enc]);
  } else {
    body = head;
  }

  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  const frame = Buffer.concat([body, crc]);

  if (!prefixed) return frame;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(frame.length, 0);
  return Buffer.concat([prefix, frame]);
}

export interface ParseResult {
  messages: RoborockMessage[];
  remaining: Buffer;
}

/**
 * Parse 0..n frames out of `data`. Returns decoded messages (payload decrypted)
 * plus any trailing bytes that form an incomplete frame.
 */
export function parseMessages(data: Buffer, localKey: string): ParseResult {
  const messages: RoborockMessage[] = [];
  let buf = data;

  while (buf.length > 0) {
    let offset = 0;
    // A frame either starts with the "1.0" magic, or with a 4-byte length prefix.
    const startsWithMagic = buf.length >= 3 && buf.subarray(0, 3).equals(VERSION);
    if (!startsWithMagic) {
      if (buf.length < 4) break; // need the prefix
      const frameLen = buf.readUInt32BE(0);
      if (buf.length < 4 + frameLen) break; // incomplete
      offset = 4;
      const frame = buf.subarray(offset, offset + frameLen);
      const msg = decodeFrame(frame, localKey);
      if (msg) messages.push(msg);
      buf = buf.subarray(offset + frameLen);
      continue;
    }
    // Magic-first (no prefix): consume greedily until we cannot.
    const consumed = tryDecodeMagicFrame(buf, localKey, messages);
    if (consumed <= 0) break;
    buf = buf.subarray(consumed);
  }

  return { messages, remaining: buf };
}

/** Decode a frame body (header..payload + crc), magic at offset 0. */
function decodeFrame(frame: Buffer, localKey: string): RoborockMessage | null {
  if (frame.length < HEADER_LEN + 4) return null;
  if (!frame.subarray(0, 3).equals(VERSION)) return null;
  const seq = frame.readUInt32BE(3);
  const random = frame.readUInt32BE(7);
  const timestamp = frame.readUInt32BE(11);
  const protocol = frame.readUInt16BE(15);

  let payload: Buffer | null = null;
  const bodyAfterHeader = frame.length - 4 - HEADER_LEN; // minus crc
  if (bodyAfterHeader >= 2) {
    const payloadLen = frame.readUInt16BE(HEADER_LEN);
    if (payloadLen > 0) {
      const enc = frame.subarray(HEADER_LEN + 2, HEADER_LEN + 2 + payloadLen);
      try {
        payload = decryptEcb(enc, deriveKey(timestamp, localKey));
        payload = maybeGunzip(payload);
      } catch {
        payload = null;
      }
    }
  }
  return { protocol, payload, seq, random, timestamp, version: VERSION };
}

/** Used when frames arrive without the length prefix; needs a length heuristic. */
function tryDecodeMagicFrame(buf: Buffer, localKey: string, out: RoborockMessage[]): number {
  // Without a prefix we can only reliably handle a payload-bearing frame by
  // reading its inner payload length. Header(17) + len(2) + payload(N) + crc(4).
  if (buf.length < HEADER_LEN + 4) return -1;
  const protocol = buf.readUInt16BE(15);
  // Heuristic: if there's room for a 2-byte length, assume a payload frame.
  if (buf.length >= HEADER_LEN + 2) {
    const payloadLen = buf.readUInt16BE(HEADER_LEN);
    const total = HEADER_LEN + 2 + payloadLen + 4;
    if (payloadLen > 0 && buf.length >= total) {
      const msg = decodeFrame(buf.subarray(0, total), localKey);
      if (msg) out.push(msg);
      return total;
    }
  }
  // No-payload frame: header + crc.
  const total = HEADER_LEN + 4;
  const msg = decodeFrame(buf.subarray(0, total), localKey);
  if (msg) out.push({ ...msg, protocol });
  return total;
}

function maybeGunzip(buf: Buffer): Buffer {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      return zlib.gunzipSync(buf);
    } catch {
      return buf;
    }
  }
  return buf;
}
