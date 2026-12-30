'use strict';

/**
 * Roborock cloud client — talks to a vacuum over the Roborock MQTT broker.
 * Used as a fallback for models (e.g. Qrevo Master / a117) that accept a local
 * TCP socket but do not answer local RPC. TypeScript port of python-roborock's
 * cloud_api.py (RoborockMqttClient).
 *
 * - MQTT over TLS (8883), MQTTv5. Auth derived from the account's rriot creds.
 * - Same message framing/AES-ECB as local, keyed on the device local_key, but
 *   request protocol 101 (with a security block) and response protocol 102.
 *
 * Uses the `mqtt` npm package.
 */

import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { connect, MqttClient } from 'mqtt';
import { buildMessage, parseMessages, makeMessage, randInt } from './message';

export interface RRiotCreds {
  u: string;
  s: string;
  h: string;
  k: string;
  r: { a: string; m: string };
}

type Logger = (msg: string, ...args: unknown[]) => void;
const noop: Logger = () => undefined;

function md5hex(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
function base62(bytes: Buffer, length: number): string {
  let num = BigInt('0x' + bytes.toString('hex'));
  let out = '';
  const base = 62n;
  while (num > 0n) {
    out = BASE62[Number(num % base)] + out;
    num /= base;
  }
  return out.padStart(length, '0').slice(-length);
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  protocol: number; // expected response protocol: 102 (normal) or 301 (secured/map)
}

export class RoborockCloudClient {
  private duid: string;
  private localKey: string;
  private log: Logger;

  private mqttUser: string;
  private hashedUser: string;
  private hashedPassword: string;
  private host: string;
  private port: number;
  private ssl: boolean;
  private clientId: string;
  private endpoint: string;
  private nonce: Buffer;
  private nonceHex: string;

  private client: MqttClient | null = null;
  private connecting: Promise<void> | null = null;
  private pending = new Map<number, Pending>();
  // Consecutive command timeouts while MQTT still says "connected": the session can go silent
  // (seen 2026-12-27: >1200 failed polls in a row until an app restart). After two, start over.
  private timeouts = 0;

  constructor(rriot: RRiotCreds, duid: string, localKey: string, log: Logger = noop) {
    this.duid = duid;
    this.localKey = localKey;
    this.log = log;

    this.mqttUser = rriot.u;
    this.hashedUser = md5hex(rriot.u + ':' + rriot.k).slice(2, 10);
    this.hashedPassword = md5hex(rriot.s + ':' + rriot.k).slice(16);

    const url = new URL(rriot.r.m);
    this.host = url.hostname;
    this.ssl = url.protocol === 'ssl:' || url.protocol === 'mqtts:';
    this.port = Number(url.port) || (this.ssl ? 8883 : 1883);

    this.clientId = base62(crypto.randomBytes(16), 22);
    this.endpoint = crypto.createHash('md5').update(rriot.k).digest().subarray(8, 14).toString('base64');
    this.nonce = crypto.randomBytes(16);
    this.nonceHex = this.nonce.toString('hex');
  }

  private get topicIn(): string {
    return `rr/m/i/${this.mqttUser}/${this.hashedUser}/${this.duid}`;
  }
  private get topicOut(): string {
    return `rr/m/o/${this.mqttUser}/${this.hashedUser}/${this.duid}`;
  }

  connect(): Promise<void> {
    if (this.client?.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;

    const proto = this.ssl ? 'mqtts' : 'mqtt';
    this.connecting = new Promise<void>((resolve, reject) => {
      const client = connect(`${proto}://${this.host}:${this.port}`, {
        clientId: this.clientId,
        username: this.hashedUser,
        password: this.hashedPassword,
        protocolVersion: 5,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 12000,
        rejectUnauthorized: false,
      });
      let settled = false;
      // connect() must always settle: with reconnectPeriod 0 mqtt.js can close or go offline without an
      // 'error' event, and a promise that never settles made every later command (and poll) hang forever.
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        this.connecting = null;
        try { client.end(true); } catch { /* ignore */ }
        reject(err);
      };
      const guard = setTimeout(() => fail(new Error('cloud connect timeout')), 20000);

      client.on('connect', () => {
        client.subscribe(this.topicOut, (err) => {
          if (err) return fail(err);
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          this.client = client;
          this.connecting = null;
          this.log(`cloud verbonden (${this.host})`);
          resolve();
        });
      });
      client.on('message', (_topic, payload) => this.onMessage(payload));
      client.on('error', (err) => {
        this.log('mqtt error', err.message);
        fail(err);
      });
      const onDown = (why: string) => (): void => {
        if (this.client === client) {
          this.client = null;
          this.log(`cloud ${why}`);
          try { client.end(true); } catch { /* ignore */ }
        }
        fail(new Error(`cloud ${why}`));
      };
      client.on('close', onDown('verbinding gesloten'));
      client.on('offline', onDown('offline'));
    });
    return this.connecting;
  }

  disconnect(): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('disconnected'));
    }
    this.pending.clear();
    if (this.client) {
      try {
        this.client.end(true);
      } catch {
        /* ignore */
      }
      this.client = null;
    }
    this.connecting = null;
  }

  async sendCommand(
    method: string,
    params: unknown[] | Record<string, unknown> = [],
    opts: { expectResponse?: boolean; timeout?: number } = {},
  ): Promise<any> {
    await this.connect();
    if (!this.client) throw new Error('cloud niet verbonden');

    const timestamp = Math.floor(Date.now() / 1000);
    const requestId = randInt(10000, 32767);
    const inner = JSON.stringify({
      id: requestId,
      method,
      params,
      security: { endpoint: this.endpoint, nonce: this.nonceHex },
    });
    const payload = Buffer.from(JSON.stringify({ dps: { '101': inner }, t: timestamp }));
    const msg = makeMessage(101, payload, { timestamp });
    const raw = buildMessage(msg, this.localKey, false);

    if (opts.expectResponse === false) {
      this.client.publish(this.topicIn, raw);
      return undefined;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if (++this.timeouts >= 2) {
          this.log(`cloud: ${this.timeouts} timeouts op rij, opnieuw verbinden`);
          this.timeouts = 0;
          this.disconnect();
        }
        reject(new Error(`id=${requestId} cloud-timeout voor ${method}`));
      }, opts.timeout ?? 10000);
      this.pending.set(requestId, { resolve, reject, timer, protocol: 102 });
      this.client!.publish(this.topicIn, raw, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }

  private onMessage(payload: Buffer): void {
    let parsed;
    try {
      parsed = parseMessages(payload, this.localKey);
    } catch (e) {
      this.log('cloud parse error', (e as Error).message);
      return;
    }
    for (const m of parsed.messages) {
      if (!m.payload) continue;
      // Secured response (e.g. maps): protocol 301 — CBC(nonce) + gzip.
      if (m.protocol === 301) {
        this.handle301(m.payload);
        continue;
      }
      if (m.protocol !== 102 && m.protocol !== 4) continue;
      let obj: any;
      try {
        obj = JSON.parse(m.payload.toString());
      } catch {
        continue;
      }
      const raw = obj?.dps?.['102'];
      if (raw === undefined) continue;
      let inner: any;
      try {
        inner = JSON.parse(raw);
      } catch {
        continue;
      }
      const p = this.pending.get(inner?.id);
      if (!p) continue;
      if (p.protocol === 301) continue; // map ack on 102 — wait for the 301 payload
      clearTimeout(p.timer);
      this.pending.delete(inner.id);
      if (inner.error) {
        p.reject(new Error(inner.error.message || `error ${inner.error.code}`));
        continue;
      }
      let result = inner.result;
      if (Array.isArray(result) && result.length === 1) result = result[0];
      this.timeouts = 0;
      p.resolve(result);
    }
  }

  /** Handle a protocol-301 secured response (24-byte header + AES-CBC(nonce) + gzip). */
  private handle301(payload: Buffer): void {
    if (payload.length < 24) return;
    const reqId = payload.readUInt16LE(16);
    const p = this.pending.get(reqId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(reqId);
    try {
      const decipher = crypto.createDecipheriv('aes-128-cbc', this.nonce, Buffer.alloc(16));
      decipher.setAutoPadding(true);
      let dec = Buffer.concat([decipher.update(payload.subarray(24)), decipher.final()]);
      if (dec.length >= 2 && dec[0] === 0x1f && dec[1] === 0x8b) dec = zlib.gunzipSync(dec);
      this.timeouts = 0;
      p.resolve(dec);
    } catch (e) {
      p.reject(e as Error);
    }
  }

  /** Fetch the active map blob (get_map_v1). */
  getMap(timeout = 15000): Promise<Buffer> {
    return this.getSecured('get_map_v1', [], timeout);
  }

  /** Fetch a raw (decompressed) blob via a secured command (response on protocol 301). */
  async getSecured(method: string, params: unknown[] | Record<string, unknown>, timeout = 15000): Promise<Buffer> {
    await this.connect();
    if (!this.client) throw new Error('cloud niet verbonden');
    const timestamp = Math.floor(Date.now() / 1000);
    const requestId = randInt(10000, 32767);
    const inner = JSON.stringify({
      id: requestId,
      method,
      params,
      security: { endpoint: this.endpoint, nonce: this.nonceHex },
    });
    const payload = Buffer.from(JSON.stringify({ dps: { '101': inner }, t: timestamp }));
    const raw = buildMessage(makeMessage(101, payload, { timestamp }), this.localKey, false);
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('map cloud-timeout'));
      }, timeout);
      this.pending.set(requestId, { resolve, reject, timer, protocol: 301 });
      this.client!.publish(this.topicIn, raw, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          reject(err);
        }
      });
    });
  }
}
