'use strict';

/**
 * Roborock local client — talks to a vacuum over TCP 58867.
 * TypeScript port of python-roborock's local_api.py.
 *
 * - On connect: sends a `hello` frame, then pings every 10s to keep the socket alive.
 * - Commands are protocol-4 RPC frames; responses are matched by the inner JSON `id`
 *   carried back in dps "102".
 * - Unsolicited device pushes (protocol 120..134) are emitted as `update` events.
 *
 * Dependency-free: Node's built-in `net`.
 */

import * as net from 'net';
import { EventEmitter } from 'events';
import { buildMessage, parseMessages, makeMessage, MessageProtocol, randInt } from './message';

const PORT = 58867;
const CMD_TIMEOUT = 8000;
const KEEPALIVE_MS = 10000;

type Logger = (msg: string, ...args: unknown[]) => void;
const noop: Logger = () => undefined;

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RoborockLocalClient extends EventEmitter {
  private host: string;
  private localKey: string;
  private log: Logger;

  private socket: net.Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private pending = new Map<number, Pending>();
  private keepAlive: ReturnType<typeof setInterval> | null = null;
  private connecting: Promise<void> | null = null;
  // Consecutive command timeouts on a socket that still looks open (robot rebooted / changed Wi-Fi):
  // after two, drop the socket so the next command reconnects instead of timing out forever.
  private timeouts = 0;

  constructor(host: string, localKey: string, log: Logger = noop) {
    super();
    this.host = host;
    this.localKey = localKey;
    this.log = log;
  }

  setHost(host: string): void {
    if (host !== this.host) {
      this.host = host;
      this.disconnect();
    }
  }

  get currentHost(): string {
    return this.host;
  }

  isConnected(): boolean {
    return !!this.socket && !this.socket.destroyed && this.socket.readable;
  }

  connect(): Promise<void> {
    if (this.isConnected()) return Promise.resolve();
    if (this.connecting) return this.connecting;

    this.connecting = new Promise<void>((resolve, reject) => {
      const sock = new net.Socket();
      sock.setTimeout(CMD_TIMEOUT);
      let settled = false;

      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          this.connecting = null;
          sock.destroy();
          reject(err);
        }
      };

      sock.once('error', onError);
      sock.once('timeout', () => onError(new Error('connect timeout')));

      sock.connect(PORT, this.host, () => {
        settled = true;
        this.connecting = null;
        this.socket = sock;
        this.buffer = Buffer.alloc(0);
        sock.setTimeout(0);
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('close', () => this.onClose());
        sock.on('error', (e) => this.log('socket error', e.message));
        this.log(`connected to ${this.host}:${PORT}`);
        // greet + keep-alive
        this.sendRaw(makeMessage(MessageProtocol.HELLO_REQUEST, null, { seq: 1, random: 22 }));
        this.startKeepAlive();
        resolve();
      });
    });
    return this.connecting;
  }

  disconnect(): void {
    if (this.keepAlive) {
      clearInterval(this.keepAlive);
      this.keepAlive = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('disconnected'));
    }
    this.pending.clear();
    this.buffer = Buffer.alloc(0);
  }

  private startKeepAlive(): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => {
      if (this.isConnected()) {
        try {
          this.sendRaw(makeMessage(MessageProtocol.PING_REQUEST, null, { seq: 2, random: 23 }));
        } catch {
          /* ignore */
        }
      }
    }, KEEPALIVE_MS);
  }

  private sendRaw(msg: Parameters<typeof buildMessage>[0]): void {
    if (!this.socket) throw new Error('not connected');
    this.socket.write(buildMessage(msg, this.localKey, true));
  }

  /**
   * Send an RPC command. Resolves with the (unwrapped) result.
   * When `expectResponse` is false, resolves immediately after writing.
   */
  async sendCommand(
    method: string,
    params: unknown[] | Record<string, unknown> = [],
    opts: { expectResponse?: boolean; timeout?: number } = {},
  ): Promise<any> {
    await this.connect();
    const timestamp = Math.floor(Date.now() / 1000);
    const requestId = randInt(10000, 32767);
    const inner = JSON.stringify({ id: requestId, method, params });
    const payload = Buffer.from(JSON.stringify({ dps: { '101': inner }, t: timestamp }));
    const msg = makeMessage(MessageProtocol.GENERAL_REQUEST, payload, { timestamp });

    if (opts.expectResponse === false) {
      this.sendRaw(msg);
      return undefined;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if (++this.timeouts >= 2) {
          this.log(`${this.timeouts} timeouts in a row, reconnecting`);
          this.timeouts = 0;
          this.disconnect();
        }
        reject(new Error(`id=${requestId} timeout for ${method}`));
      }, opts.timeout ?? CMD_TIMEOUT);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.sendRaw(msg);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(e as Error);
      }
    });
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    let parsed;
    try {
      parsed = parseMessages(this.buffer, this.localKey);
    } catch (e) {
      this.log('parse error', (e as Error).message);
      this.buffer = Buffer.alloc(0);
      return;
    }
    this.buffer = parsed.remaining;
    for (const m of parsed.messages) this.dispatch(m);
  }

  private dispatch(m: { protocol: number; payload: Buffer | null; seq: number }): void {
    if (!m.payload) return;
    if (m.protocol === 4 || m.protocol === 102) {
      let obj: any;
      try {
        obj = JSON.parse(m.payload.toString());
      } catch {
        return;
      }
      const dps = obj?.dps;
      if (!dps) return;
      const raw = dps['102'];
      if (raw === undefined) return;
      let inner: any;
      try {
        inner = JSON.parse(raw);
      } catch {
        return;
      }
      const id = inner?.id;
      const p = this.pending.get(id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(id);
      this.timeouts = 0;
      if (inner.error) {
        p.reject(new Error(inner.error.message || `error ${inner.error.code}`));
        return;
      }
      let result = inner.result;
      if (Array.isArray(result) && result.length === 1) result = result[0];
      p.resolve(result);
    } else if (m.protocol >= 120 && m.protocol <= 134) {
      // unsolicited device update push
      this.emit('update', m.protocol, m.payload);
    }
  }

  private onClose(): void {
    this.log(`socket to ${this.host} closed`);
    if (this.keepAlive) {
      clearInterval(this.keepAlive);
      this.keepAlive = null;
    }
    this.socket = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('connection closed'));
    }
    this.pending.clear();
    this.emit('close');
  }
}
