'use strict';

/**
 * Roborock cloud Web-API — used ONLY during pairing to obtain each vacuum's
 * local_key (and product/model). TypeScript port of python-roborock's api.py
 * (RoborockApiClient). Auth supports the e-mail verification-code flow, which is
 * required for two-factor Roborock accounts.
 *
 * Dependency-free: global `fetch` + Node's built-in `crypto`.
 */

import * as crypto from 'crypto';

const DEFAULT_URL = 'https://euiot.roborock.com';

export interface RRiot {
  u: string;
  s: string;
  h: string;
  k: string;
  r: { a: string; m?: string; l?: string };
}
export interface UserData {
  token: string;
  rruid?: string;
  rriot: RRiot;
  [k: string]: unknown;
}
export interface HomeDataDevice {
  duid: string;
  name: string;
  localKey: string;
  pv?: string;
  productId?: string;
  online?: boolean;
  [k: string]: unknown;
}
export interface HomeDataProduct {
  id: string;
  name?: string;
  model?: string;
  [k: string]: unknown;
}
export interface HomeDataRoom {
  id: number | string;
  name: string;
}
export interface HomeData {
  devices: HomeDataDevice[];
  receivedDevices: HomeDataDevice[];
  products: HomeDataProduct[];
  rooms: HomeDataRoom[];
  [k: string]: unknown;
}

export class RoborockApiError extends Error {
  code: number | string;
  constructor(code: number | string, message: string) {
    super(message);
    this.code = code;
    this.name = 'RoborockApiError';
  }
}

function md5hex(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

/** Builds a Hawk Authorization header for an IoT-API path (uses rriot creds only). */
export function hawkAuthHeader(rriot: RRiot, path: string): string {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(6).toString('base64url').slice(0, 8);
  const prestr = [rriot.u, rriot.s, nonce, String(ts), md5hex(path), '', ''].join(':');
  const mac = crypto.createHmac('sha256', rriot.h).update(prestr).digest('base64');
  return `Hawk id="${rriot.u}", s="${rriot.s}", ts="${ts}", nonce="${nonce}", mac="${mac}"`;
}

export interface RoborockScene {
  id: number;
  name: string;
}

/** Lists the saved routines/scenes for a device (rriot creds only — no fresh login needed). */
export async function getScenes(rriot: RRiot, deviceId: string): Promise<RoborockScene[]> {
  const path = `/user/scene/device/${deviceId}`;
  const res = await fetch(`${rriot.r.a}${path}`, { method: 'get', headers: { Authorization: hawkAuthHeader(rriot, path) } });
  const json: any = await res.json();
  if (!json.success) throw new RoborockApiError(json.code || 'err', JSON.stringify(json));
  return (json.result || []).map((s: any) => ({ id: s.id, name: s.name }));
}

/** Triggers a saved routine/scene by id. */
export async function executeScene(rriot: RRiot, sceneId: number): Promise<void> {
  const path = `/user/scene/${sceneId}/execute`;
  const res = await fetch(`${rriot.r.a}${path}`, { method: 'post', headers: { Authorization: hawkAuthHeader(rriot, path) } });
  const json: any = await res.json();
  if (!json.success) throw new RoborockApiError(json.code || 'err', JSON.stringify(json));
}
function md5base64(buf: Buffer): string {
  return crypto.createHash('md5').update(buf).digest('base64');
}

export class RoborockWebApi {
  private username: string;
  private deviceId: string;
  private baseUrl: string | null = null;

  constructor(username: string) {
    this.username = username;
    this.deviceId = crypto.randomBytes(16).toString('base64url');
  }

  private headerClientId(): string {
    return md5base64(Buffer.from(this.username + this.deviceId));
  }

  private async getBaseUrl(): Promise<string> {
    if (this.baseUrl) return this.baseUrl;
    const url = `${DEFAULT_URL}/api/v1/getUrlByEmail?email=${encodeURIComponent(this.username)}&needtwostepauth=false`;
    const res = await fetch(url, { method: 'post' });
    const json: any = await res.json();
    if (json.code !== 200) {
      if (json.code === 2003) throw new RoborockApiError(2003, 'Ongeldig e-mailadres.');
      throw new RoborockApiError(json.code, json.error || json.msg || 'getUrlByEmail mislukt');
    }
    this.baseUrl = json.data?.url || DEFAULT_URL;
    return this.baseUrl as string;
  }

  private async apiV1(method: string, path: string, params: Record<string, string>): Promise<any> {
    const base = await this.getBaseUrl();
    const qs = new URLSearchParams(params).toString();
    const res = await fetch(`${base}${path}?${qs}`, {
      method,
      headers: { header_clientid: this.headerClientId() },
    });
    return res.json();
  }

  /** Sends a verification code to the account e-mail. */
  async requestCode(): Promise<void> {
    const json = await this.apiV1('post', '/api/v1/sendEmailCode', {
      username: this.username,
      type: 'auth',
    });
    if (json.code !== 200) {
      if (json.code === 2008) throw new RoborockApiError(2008, 'Account bestaat niet.');
      if (json.code === 9002) {
        throw new RoborockApiError(9002, 'Te veel code-aanvragen bij Roborock. Wacht ~15 minuten en probeer dan opnieuw (1x).');
      }
      throw new RoborockApiError(json.code, `${json.msg} (code ${json.code})`);
    }
  }

  /** Logs in with the e-mail verification code → UserData. */
  async codeLogin(code: string): Promise<UserData> {
    const json = await this.apiV1('post', '/api/v1/loginWithCode', {
      username: this.username,
      verifycode: code,
      verifycodetype: 'AUTH_EMAIL_CODE',
    });
    if (json.code !== 200) {
      if (json.code === 2018) throw new RoborockApiError(2018, 'Ongeldige code.');
      throw new RoborockApiError(json.code, `${json.msg} (code ${json.code})`);
    }
    return json.data as UserData;
  }

  /** Logs in with a password (only works without 2FA). */
  async passLogin(password: string): Promise<UserData> {
    const json = await this.apiV1('post', '/api/v1/login', {
      username: this.username,
      password,
      needtwostepauth: 'false',
    });
    if (json.code !== 200) throw new RoborockApiError(json.code, `${json.msg} (code ${json.code})`);
    return json.data as UserData;
  }

  /** Full home data (devices + products) via the Hawk-authenticated IoT endpoint. */
  async getHomeData(userData: UserData): Promise<HomeData> {
    const base = await this.getBaseUrl();
    // 1) home id
    const detailRes = await fetch(`${base}/api/v1/getHomeDetail`, {
      method: 'get',
      headers: { header_clientid: this.headerClientId(), Authorization: userData.token },
    });
    const detail: any = await detailRes.json();
    if (detail.code !== 200) throw new RoborockApiError(detail.code, `${detail.msg} (code ${detail.code})`);
    const homeId = detail.data?.rrHomeId;

    // 2) Hawk-signed request to the IoT API
    const rriot = userData.rriot;
    const homeRes = await fetch(`${rriot.r.a}/user/homes/${homeId}`, {
      method: 'get',
      headers: { Authorization: hawkAuthHeader(rriot, `/user/homes/${homeId}`) },
    });
    const home: any = await homeRes.json();
    if (!home.success) throw new RoborockApiError(home.code || 'err', JSON.stringify(home));
    const result = home.result || {};
    return {
      devices: result.devices || [],
      receivedDevices: result.receivedDevices || [],
      products: result.products || [],
      rooms: result.rooms || [],
    };
  }
}
