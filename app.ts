'use strict';

import Homey from 'homey';
import { RoborockWebApi } from './lib/web-api';

interface PendingLogin {
  email: string;
  api: RoborockWebApi;
}

export interface RefreshResult {
  device: string;
  maps: number;
  error?: string;
}

interface RefreshState {
  running: boolean;
  results: RefreshResult[];
  at: number;
}

export default class RoborockApp extends Homey.App {
  private pendingLogin: PendingLogin | null = null;
  private refresh: RefreshState = { running: false, results: [], at: 0 };

  async onInit(): Promise<void> {
    this.log('Roborock (lokaal) app gestart');
    this.registerMapWidget();
  }

  /** Last e-mail used, so the refresh widget can pre-fill it. */
  getRoborockEmail(): string {
    return (this.homey.settings.get('roborock_email') as string) || '';
  }

  /** Step 1: send a verification code to the account e-mail. */
  async requestRoborockCode(email: string): Promise<void> {
    const mail = (email || '').trim();
    if (!mail) throw new Error('Vul je Roborock e-mailadres in.');
    const api = new RoborockWebApi(mail);
    await api.requestCode();
    this.pendingLogin = { email: mail, api };
    this.homey.settings.set('roborock_email', mail);
    this.log('Verificatiecode aangevraagd.');
  }

  /** Step 2: log in with the code + refresh each robot's session (fast). Map caching
   *  then runs in the BACKGROUND so the widget's ~10s API call can't time out. */
  async loginAndRefreshMaps(email: string, code: string): Promise<{ robots: string[] }> {
    const mail = (email || '').trim();
    const verify = (code || '').trim();
    if (!verify) throw new Error('Vul de code uit je mail in.');

    // Reuse the instance from step 1 (same clientid) when possible.
    const api =
      this.pendingLogin && this.pendingLogin.email === mail
        ? this.pendingLogin.api
        : new RoborockWebApi(mail);

    const userData = await api.codeLogin(verify);
    this.homey.settings.set('roborock_email', mail);
    const home = await api.getHomeData(userData);
    const homeDevices = [...home.devices, ...home.receivedDevices];

    const paired = this.homey.drivers.getDriver('vacuum').getDevices();
    const matched: any[] = [];
    for (const hd of homeDevices) {
      const dev: any = paired.find((d) => d.getData().id === (hd as any).duid);
      if (!dev) continue;
      await dev.applyCredentials(userData.rriot, (hd as any).localKey);
      matched.push(dev);
    }
    this.pendingLogin = null;
    if (!matched.length) throw new Error('Ingelogd, maar geen gekoppelde robots gevonden.');
    this.startMapRefresh(matched); // background — don't block the widget call
    return { robots: matched.map((d) => d.getName()) };
  }

  /** Re-cache maps for every paired robot using the EXISTING session (no re-login). */
  async refreshMapsOnly(): Promise<{ robots: string[] }> {
    const paired = this.homey.drivers.getDriver('vacuum').getDevices();
    if (!paired.length) throw new Error('Geen gekoppelde robots gevonden.');
    this.startMapRefresh(paired as any[]);
    return { robots: paired.map((d) => d.getName()) };
  }

  /** Kick off (or ignore if already running) a background map re-cache. */
  private startMapRefresh(devices: any[]): void {
    if (this.refresh.running) return;
    this.refresh = { running: true, results: [], at: 0 };
    void (async () => {
      const results: RefreshResult[] = [];
      for (const dev of devices) {
        try {
          results.push(await dev.refreshMapCache());
        } catch (e) {
          results.push({ device: dev.getName(), maps: 0, error: (e as Error).message });
        }
      }
      this.refresh = { running: false, results, at: Date.now() };
    })().catch((e) => {
      this.refresh = { running: false, results: [{ device: '?', maps: 0, error: (e as Error).message }], at: Date.now() };
    });
  }

  /** Progress of the background map re-cache (widget polls this). */
  getRefreshStatus(): RefreshState {
    return this.refresh;
  }

  /** Raw + decoded status of every robot, for troubleshooting. */
  async collectDiagnostics(): Promise<any[]> {
    const paired = this.homey.drivers.getDriver('vacuum').getDevices();
    const out: any[] = [];
    for (const dev of paired as any[]) {
      try {
        out.push(await dev.getDiagnostics());
      } catch (e) {
        out.push({ name: dev.getName(), error: (e as Error).message });
      }
    }
    return out;
  }

  /** Let the map widget pick which vacuum to show. */
  private registerMapWidget(): void {
    try {
      const widget = (this.homey as any).dashboards?.getWidget?.('map');
      if (!widget) return;
      widget.registerSettingAutocompleteListener('device', async (query: string) => {
        const driver = this.homey.drivers.getDriver('vacuum');
        return driver
          .getDevices()
          .map((d) => ({ name: d.getName(), id: d.getData().id }))
          .filter((i) => i.name.toLowerCase().includes((query || '').toLowerCase()));
      });
      // Map list depends on the chosen device.
      widget.registerSettingAutocompleteListener('map', async (query: string, settings: any) => {
        const deviceId = settings?.device?.id;
        const driver = this.homey.drivers.getDriver('vacuum');
        const device: any = driver.getDevices().find((d) => d.getData().id === deviceId);
        const base = [{ name: 'Actieve kaart', id: -1 }];
        const maps = device ? await device.listMaps().catch(() => []) : [];
        return base
          .concat(maps.map((m: any) => ({ name: m.name, id: m.flag })))
          .filter((i) => i.name.toLowerCase().includes((query || '').toLowerCase()));
      });
    } catch (e) {
      this.error('widget autocomplete', e);
    }
  }
}

module.exports = RoborockApp;
