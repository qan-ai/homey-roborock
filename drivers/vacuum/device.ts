'use strict';

import Homey from 'homey';
import { RoborockLocalClient } from '../../lib/local-client';
import { RoborockCloudClient } from '../../lib/cloud-client';
import { discoverIps } from '../../lib/discovery';
import { getScenes, executeScene } from '../../lib/web-api';
import { parseMap, cropToContent } from '../../lib/map-parser';
import { encodePng } from '../../lib/png';
import { CachedMap, readCachedMap, writeCachedMap } from '../../lib/map-cache';
import {
  normalizeStatus,
  normalizeConsumable,
  FAN_KEY_TO_CODE,
  MOP_INTENSITY_KEY_TO_CODE,
  MOP_MODE_KEY_TO_CODE,
  STATE_NAMES,
  errorName,
  DOCK_ERROR_NAMES,
} from '../../lib/codes';

const CONSUMABLE_FIELD: Record<string, string> = {
  main_brush: 'main_brush_work_time',
  side_brush: 'side_brush_work_time',
  filter: 'filter_work_time',
  sensor: 'sensor_dirty_time',
};

type TransportName = 'local' | 'cloud';
interface Transport {
  name: TransportName;
  client: { sendCommand(m: string, p?: any, o?: any): Promise<any>; disconnect(): void };
  timeout: number;
}

export default class RoborockVacuum extends Homey.Device {
  private local: RoborockLocalClient | null = null;
  private cloud: RoborockCloudClient | null = null;
  private preferred: TransportName | null = null;
  private currentMapFlag: number | null = null;
  private targetTimer: ReturnType<typeof setTimeout> | null = null;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollCount = 0;
  private pollFails = 0;
  private firstPollDone = false;
  private lastState = -1;
  private lastError = 0;

  async onInit(): Promise<void> {
    const localKey: string = this.getStoreValue('localKey');
    const rriot = this.getStoreValue('rriot');
    const duid = this.getData().id;
    this.preferred = this.getStoreValue('transport') || null;

    // Migration: add capabilities introduced after this device was paired.
    for (const cap of ['roborock_mop_intensity', 'roborock_mop_mode', 'roborock_clean_target']) {
      if (!this.hasCapability(cap)) await this.addCapability(cap).catch(() => undefined);
    }

    // Limit the pickers to what this model actually supports.
    await this.applyPickerOptions();
    await this.setStateLabels();

    // Listeners (require an active transport).
    this.registerCapabilityListener('vacuumcleaner_state', (value: string) => this.onStateSet(value));
    this.registerCapabilityListener('roborock_fan_power', (value: string) => this.setFanPower(value));
    this.registerCapabilityListener('roborock_mop_intensity', (value: string) => this.setMopIntensity(value));
    this.registerCapabilityListener('roborock_mop_mode', (value: string) => this.setMopMode(value));
    // Debounced: only act ~2s after the picker settles (re-scrolling resets it).
    this.registerCapabilityListener('roborock_clean_target', (value: string) => {
      if (this.targetTimer) this.homey.clearTimeout(this.targetTimer);
      this.targetTimer = this.homey.setTimeout(() => {
        this.targetTimer = null;
        if (value === 'full') {
          this.startCleaning().catch((e) => this.error('clean_target full', e));
        } else {
          const seg = Number(value);
          if (!Number.isNaN(seg)) this.cleanRoom(seg, 1).catch((e) => this.error('clean_target room', e));
        }
      }, 2000);
      return Promise.resolve();
    });

    // Build cloud transport (if we have the account creds).
    if (rriot && rriot.u) {
      this.cloud = new RoborockCloudClient(rriot, duid, localKey, (m, ...a) => this.log('[cloud]', m, ...a));
    }

    // Resolve local IP (setting → discovery).
    let ip = this.getSetting('ip');
    if (!ip) {
      try {
        const map = await discoverIps(5000);
        if (map.get(duid)) {
          ip = map.get(duid);
          await this.setSettings({ ip }).catch(() => undefined);
        }
      } catch {
        /* ignore */
      }
    }
    if (ip) this.local = new RoborockLocalClient(ip, localKey, (m, ...a) => this.log(m, ...a));

    if (!this.local && !this.cloud) {
      await this.setUnavailable('Geen verbinding mogelijk: stel een IP-adres in.').catch(() => undefined);
      return;
    }

    await this.poll();
    const interval = Math.max(10, Number(this.getSetting('poll_interval')) || 30);
    this.pollTimer = this.homey.setInterval(() => this.poll(), interval * 1000);
    this.log(`Roborock "${this.getName()}" gestart (transport: ${this.preferred ?? 'auto'})`);
    void this.buildCleanTargets();
  }

  /** Fill the on-tile "Clean" picker with: Full + each room (by name). */
  private async buildCleanTargets(): Promise<void> {
    if (!this.hasCapability('roborock_clean_target')) return;
    const named: { id: number | string; name: string }[] = this.getStoreValue('rooms') || [];
    const nameById = new Map(named.map((r) => [String(r.id), r.name]));
    let mapping: any[] = [];
    try {
      mapping = await this.query('get_room_mapping');
    } catch {
      mapping = [];
    }
    const values: { id: string; title: { en: string; nl: string } }[] = [
      { id: 'full', title: { en: 'Full clean', nl: 'Volledig' } },
    ];
    for (const r of Array.isArray(mapping) ? mapping : []) {
      const seg = Array.isArray(r) ? r[0] : r;
      const iot = Array.isArray(r) ? String(r[1]) : undefined;
      const name = (iot !== undefined && nameById.get(iot)) || `Kamer ${seg}`;
      values.push({ id: String(seg), title: { en: name, nl: name } });
    }
    await this.setCapabilityOptions('roborock_clean_target', { values }).catch((e) =>
      this.error('opties clean_target', e),
    );
    if (this.getCapabilityValue('roborock_clean_target') == null) {
      await this.setCapabilityValue('roborock_clean_target', 'full').catch(() => undefined);
    }
  }

  /** Restrict the enum pickers to the values this model supports. */
  private async applyPickerOptions(): Promise<void> {
    const model = String(this.getStoreValue('model') || '');
    const isMaster = /a117/i.test(model) || /master/i.test(this.getName());

    const LBL: Record<string, { en: string; nl: string }> = {
      quiet: { en: 'Quiet', nl: 'Stil' },
      balanced: { en: 'Balanced', nl: 'Gebalanceerd' },
      turbo: { en: 'Turbo', nl: 'Turbo' },
      max: { en: 'Max', nl: 'Max' },
      low: { en: 'Low', nl: 'Laag' },
      medium: { en: 'Medium', nl: 'Gemiddeld' },
      high: { en: 'High', nl: 'Hoog' },
      custom: { en: 'Custom', nl: 'Aangepast' },
      fast: { en: 'Fast', nl: 'Snel' },
      deep: { en: 'Deep', nl: 'Grondig' },
      smart_mode: { en: 'Smart (AI)', nl: 'Slim (AI)' },
    };
    const offFan = { en: 'No suction', nl: 'Niet zuigen' };
    const offWater = { en: 'No mopping', nl: 'Niet dweilen' };
    const fan = ['off', 'quiet', 'balanced', 'turbo', 'max'];
    const water = ['off', 'low', 'medium', 'high', 'custom'];
    const route = ['fast', 'deep'];
    if (isMaster) {
      fan.push('smart_mode');
      water.push('smart_mode');
      route.push('smart_mode');
    }
    const set = async (cap: string, ids: string[], offTitle?: { en: string; nl: string }): Promise<void> => {
      if (!this.hasCapability(cap)) return;
      const values = ids.map((id) => ({ id, title: id === 'off' && offTitle ? offTitle : LBL[id] }));
      await this.setCapabilityOptions(cap, { values }).catch((e) => this.error(`opties ${cap}`, e));
    };
    await set('roborock_fan_power', fan, offFan);
    await set('roborock_mop_intensity', water, offWater);
    await set('roborock_mop_mode', route);
  }

  /** Custom labels for the vacuum state (Busy / Ready / Returning to dock). */
  private async setStateLabels(): Promise<void> {
    if (!this.hasCapability('vacuumcleaner_state')) return;
    const values = [
      { id: 'cleaning', title: { en: 'Busy', nl: 'Bezig' } },
      { id: 'spot_cleaning', title: { en: 'Busy', nl: 'Bezig' } },
      { id: 'docked', title: { en: 'Returning to dock', nl: 'Terug naar laadstation' } },
      { id: 'charging', title: { en: 'Charging', nl: 'Opladen' } },
      { id: 'stopped', title: { en: 'Ready', nl: 'Gereed' } },
    ];
    await this.setCapabilityOptions('vacuumcleaner_state', { values }).catch((e) =>
      this.error('opties vacuumcleaner_state', e),
    );
  }

  // --- transport routing ---------------------------------------------------

  private transports(): Transport[] {
    const local: Transport | null = this.local ? { name: 'local', client: this.local, timeout: 6000 } : null;
    const cloud: Transport | null = this.cloud ? { name: 'cloud', client: this.cloud, timeout: 10000 } : null;
    const ordered = this.preferred === 'cloud' ? [cloud, local] : [local, cloud];
    return ordered.filter((t): t is Transport => t !== null);
  }

  /** Query (await response) with local-first / cloud fallback; remembers the winner. */
  private async query(method: string, params: unknown[] = []): Promise<any> {
    let lastErr: Error | undefined;
    for (const t of this.transports()) {
      try {
        // Hard deadline incl. connecting, so one stuck transport can never block the poll loop.
        const res = await withDeadline(t.client.sendCommand(method, params, { timeout: t.timeout }), t.timeout + 25000, `${t.name} ${method}`);
        if (this.preferred !== t.name) {
          this.preferred = t.name;
          await this.setStoreValue('transport', t.name).catch(() => undefined);
          this.log(`transport → ${t.name}`);
        }
        return res;
      } catch (e) {
        lastErr = e as Error;
        // Log every transport's error (not only the last one), so a silent cloud shows up in 'diag'.
        if (method === 'get_status') this.log(`${t.name} ${method} mislukt: ${lastErr.message.replace(/id=\d+ /, '')}`);
      }
    }
    throw lastErr ?? new Error('geen transport beschikbaar');
  }

  /** Fire-and-forget action to the preferred transport only (avoids double execution). */
  private async action(method: string, params: unknown[] = []): Promise<void> {
    const list = this.transports();
    if (!list.length) throw new Error('Geen verbinding.');
    await list[0].client.sendCommand(method, params, { expectResponse: false });
    this.homey.setTimeout(() => this.poll().catch(() => undefined), 1500);
  }

  // --- polling -------------------------------------------------------------

  private polling = false;

  private async poll(): Promise<void> {
    if (!this.local && !this.cloud) return;
    if (this.polling) return; // previous poll still running: do not pile up
    this.polling = true;
    try {
      await this.pollOnce();
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(): Promise<void> {
    try {
      const raw = await this.query('get_status');
      const s = normalizeStatus(raw);
      this.pollFails = 0;
      await this.setAvailable().catch(() => undefined);

      await this.safeSet('vacuumcleaner_state', s.homeyState);
      if (s.battery !== null) {
        await this.safeSet('measure_battery', s.battery);
        await this.safeSet('alarm_battery', s.battery <= 20);
      }
      if (s.fanKey) await this.safeSet('roborock_fan_power', s.fanKey);
      if (s.mopIntensityKey) await this.safeSet('roborock_mop_intensity', s.mopIntensityKey);
      if (s.mopModeKey) await this.safeSet('roborock_mop_mode', s.mopModeKey);
      if (s.cleanAreaM2 !== null) await this.safeSet('roborock_clean_area', s.cleanAreaM2);
      if (s.cleanTimeMin !== null) await this.safeSet('roborock_clean_time', s.cleanTimeMin);
      await this.safeSet('roborock_error', s.errorCode === 0 ? STATE_NAMES[raw.state] ?? 'OK' : s.errorName);

      const state: number = raw.state;
      if (this.firstPollDone && state !== this.lastState) {
        await this.trigger('status_changed', { status: STATE_NAMES[state] ?? String(state) });
        if (s.docked && this.lastState !== 6 && this.lastState !== 15) {
          await this.trigger('returned_to_dock', {});
        }
        if ([5, 11, 16, 17, 18].includes(this.lastState) && s.docked) {
          await this.trigger('cleaning_finished', {});
        }
      }
      if (this.firstPollDone && s.errorCode !== 0 && s.errorCode !== this.lastError) {
        await this.trigger('error_occurred', { error: s.errorName });
      }
      this.lastState = state;
      this.lastError = s.errorCode;

      if (this.pollCount % 5 === 0) {
        try {
          const c = normalizeConsumable(await this.query('get_consumable'));
          if (c.filterPct !== null) await this.safeSet('roborock_filter_life', c.filterPct);
          if (c.mainBrushPct !== null) await this.safeSet('roborock_main_brush_life', c.mainBrushPct);
          if (c.sideBrushPct !== null) await this.safeSet('roborock_side_brush_life', c.sideBrushPct);
          if (c.sensorPct !== null) await this.safeSet('roborock_sensor_life', c.sensorPct);
        } catch {
          /* best-effort */
        }
      }

      this.pollCount++;
      this.firstPollDone = true;
    } catch (err) {
      // Tolerate transient timeouts (a docked robot sleeps its local API; the
      // cloud is occasionally slow). Only flag the device after several misses
      // in a row, so the tile doesn't flicker on a single hiccup.
      this.pollFails++;
      this.log(`poll mislukt (${this.pollFails})`, (err as Error).message);
      if (this.pollFails >= 3) {
        await this.setUnavailable('Stofzuiger niet bereikbaar.').catch(() => undefined);
      }
    }
  }

  // --- flow / capability commands -----------------------------------------

  private async onStateSet(value: string): Promise<void> {
    switch (value) {
      case 'cleaning':
      case 'spot_cleaning':
        return this.action('app_start');
      case 'docked':
      case 'charging':
        return this.action('app_charge');
      case 'stopped':
        return this.action('app_stop');
      default:
        return undefined;
    }
  }

  async startCleaning(): Promise<void> {
    return this.action('app_start');
  }
  async pauseCleaning(): Promise<void> {
    return this.action('app_pause');
  }
  async stopCleaning(): Promise<void> {
    return this.action('app_stop');
  }
  async returnToDock(): Promise<void> {
    return this.action('app_charge');
  }
  async locate(): Promise<void> {
    return this.action('find_me');
  }
  async setFanPower(key: string): Promise<void> {
    const code = FAN_KEY_TO_CODE[key];
    if (code === undefined) throw new Error(`Onbekende zuigkracht: ${key}`);
    if (key === 'off' && this.getCapabilityValue('roborock_mop_intensity') === 'off') {
      throw new Error('Zuigen en dweilen kunnen niet allebei uit staan.');
    }
    await this.action('set_custom_mode', [code]);
    await this.safeSet('roborock_fan_power', key);
  }
  async setMopIntensity(key: string): Promise<void> {
    const code = MOP_INTENSITY_KEY_TO_CODE[key];
    if (code === undefined) throw new Error(`Onbekende waterhoeveelheid: ${key}`);
    if (key === 'off' && this.getCapabilityValue('roborock_fan_power') === 'off') {
      throw new Error('Zuigen en dweilen kunnen niet allebei uit staan.');
    }
    await this.action('set_water_box_custom_mode', [code]);
    await this.safeSet('roborock_mop_intensity', key);
  }
  async setMopMode(key: string): Promise<void> {
    const code = MOP_MODE_KEY_TO_CODE[key];
    if (code === undefined) throw new Error(`Onbekende dweilroute: ${key}`);
    await this.action('set_mop_mode', [code]);
    await this.safeSet('roborock_mop_mode', key);
  }

  async emptyBin(): Promise<void> {
    return this.action('app_start_collect_dust');
  }
  async washMop(): Promise<void> {
    return this.action('app_start_wash');
  }
  async stopWash(): Promise<void> {
    return this.action('app_stop_wash');
  }
  async spotClean(): Promise<void> {
    return this.action('app_spot');
  }

  async cleanRoom(segmentId: number, passes = 1, mapFlag?: number): Promise<void> {
    await this.ensureMapLoaded(mapFlag);
    return this.action('app_segment_clean', [{ segments: [segmentId], repeat: passes }]);
  }

  /** Load a specific saved map before cleaning (needed for multi-level homes). */
  private async ensureMapLoaded(flag?: number): Promise<void> {
    if (flag === undefined || flag === null || this.currentMapFlag === flag) return;
    try {
      await this.query('load_multi_map', [flag]);
      this.currentMapFlag = flag;
      await new Promise((r) => this.homey.setTimeout(r, 5000)); // give the robot time to switch
    } catch (e) {
      this.log('load_multi_map mislukt', (e as Error).message);
    }
  }
  async cleanRooms(names: string, passes = 1): Promise<void> {
    const ids = await this.resolveRoomIds(names);
    if (!ids.length) throw new Error('Geen geldige kamers gevonden.');
    return this.action('app_segment_clean', [{ segments: ids, repeat: passes }]);
  }

  /** Resolve a comma-separated list of room names/ids → segment ids (in order). */
  private async resolveRoomIds(input: string): Promise<number[]> {
    const named: { id: number | string; name: string }[] = this.getStoreValue('rooms') || [];
    const nameById = new Map(named.map((r) => [String(r.id), r.name.toLowerCase()]));
    let mapping: any[] = [];
    try {
      mapping = await this.query('get_room_mapping');
    } catch {
      mapping = [];
    }
    // segmentId -> room name (via iot id)
    const segToName = new Map<number, string>();
    for (const r of Array.isArray(mapping) ? mapping : []) {
      const segId = Array.isArray(r) ? Number(r[0]) : Number(r);
      const iotId = Array.isArray(r) ? String(r[1]) : undefined;
      const nm = iotId !== undefined ? nameById.get(iotId) : undefined;
      if (nm) segToName.set(segId, nm);
    }
    const out: number[] = [];
    for (const raw of input.split(',')) {
      const token = raw.trim().toLowerCase();
      if (!token) continue;
      if (/^\d+$/.test(token)) {
        out.push(Number(token)); // direct segment id
        continue;
      }
      for (const [segId, nm] of segToName) {
        if (nm === token) {
          out.push(segId);
          break;
        }
      }
    }
    return out;
  }

  async resetConsumable(type: string): Promise<void> {
    const field = CONSUMABLE_FIELD[type];
    if (!field) throw new Error(`Onbekend verbruiksartikel: ${type}`);
    return this.action('reset_consumable', [field]);
  }

  async roomAutocomplete(query: string): Promise<{ name: string; id: string }[]> {
    if (!this.local && !this.cloud) return [];
    try {
      const mapping: any[] = await this.query('get_room_mapping');
      const named: { id: number | string; name: string }[] = this.getStoreValue('rooms') || [];
      const nameById = new Map(named.map((r) => [String(r.id), r.name]));
      const items = (Array.isArray(mapping) ? mapping : []).map((r: any) => {
        const segId = Array.isArray(r) ? r[0] : r;
        const iotId = Array.isArray(r) ? r[1] : undefined;
        const name = (iotId !== undefined && nameById.get(String(iotId))) || `Kamer ${segId}`;
        return { name, id: String(segId) };
      });
      const q = (query || '').toLowerCase();
      return items.filter((i) => i.name.toLowerCase().includes(q));
    } catch {
      return [];
    }
  }

  // --- routines / scenes (cloud) ------------------------------------------

  async sceneAutocomplete(query: string): Promise<{ name: string; id: string }[]> {
    const rriot = this.getStoreValue('rriot');
    if (!rriot) return [];
    try {
      const scenes = await getScenes(rriot, this.getData().id);
      const q = (query || '').toLowerCase();
      return scenes
        .map((s) => ({ name: s.name, id: String(s.id) }))
        .filter((i) => i.name.toLowerCase().includes(q));
    } catch (e) {
      this.log('scenes ophalen mislukt', (e as Error).message);
      return [];
    }
  }

  // --- map (for the dashboard widget) -------------------------------------

  /** List the saved (multi-level) maps: [{ flag, name }]. */
  async listMaps(): Promise<{ flag: number; name: string }[]> {
    try {
      const res = await this.query('get_multi_maps_list');
      const info: any[] = res?.map_info || res?.[0]?.map_info || [];
      return info
        .map((m) => ({ flag: Number(m.mapFlag), name: m.name || `Kaart ${m.mapFlag}` }))
        .filter((m) => !Number.isNaN(m.flag));
    } catch {
      return [];
    }
  }

  async getMapData(mapFlag?: number): Promise<{
    png: string;
    width: number;
    height: number;
    rooms: { id: number; cx: number; cy: number; name: string }[];
    robot: { x: number; y: number } | null;
  }> {
    if (!this.cloud) throw new Error('Kaart vereist de cloud-verbinding; niet beschikbaar.');
    // A specific saved map can be fetched without switching the active map.
    const raw =
      mapFlag === undefined || mapFlag === null
        ? await this.cloud.getMap(20000)
        : await this.cloud.getSecured('get_multi_map', { map_index: mapFlag }, 20000);
    const parsed = cropToContent(parseMap(raw));
    const png = encodePng(parsed.width, parsed.height, parsed.rgba).toString('base64');

    // segment id → room name
    const named: { id: number | string; name: string }[] = this.getStoreValue('rooms') || [];
    const nameByIot = new Map(named.map((r) => [String(r.id), r.name]));
    let mapping: any[] = [];
    try {
      mapping = await this.query('get_room_mapping');
    } catch {
      mapping = [];
    }
    const segToName = new Map<number, string>();
    for (const r of Array.isArray(mapping) ? mapping : []) {
      const seg = Array.isArray(r) ? Number(r[0]) : Number(r);
      const iot = Array.isArray(r) ? String(r[1]) : undefined;
      const nm = iot !== undefined ? nameByIot.get(iot) : undefined;
      if (nm) segToName.set(seg, nm);
    }
    const rooms = parsed.rooms.map((r) => ({
      id: r.id,
      cx: r.cx,
      cy: r.cy,
      name: segToName.get(r.id) || `Kamer ${r.id}`,
    }));
    return { png, width: parsed.width, height: parsed.height, rooms, robot: parsed.robot };
  }

  /** Read a previously cached map for the dashboard widget (no cloud needed). */
  async getCachedMapData(mapFlag?: number): Promise<CachedMap> {
    const flag = mapFlag === undefined || mapFlag === null || mapFlag < 0 ? 'active' : mapFlag;
    const duid = this.getData().id;
    const cached = await readCachedMap(duid, flag);
    if (cached) return cached;
    // Fall back to the active map if this specific floor isn't cached yet.
    if (flag !== 'active') {
      const act = await readCachedMap(duid, 'active');
      if (act) return act;
    }
    throw new Error('Nog geen kaart opgeslagen. Open de Roborock-widget en druk op “Vernieuwen”.');
  }

  /** Re-fetch every saved map from the cloud and cache it locally. Returns how many. */
  async refreshMapCache(): Promise<{ device: string; maps: number }> {
    if (!this.cloud) throw new Error('Geen cloud-verbinding voor deze robot.');
    const duid = this.getData().id;
    let count = 0;
    // The active map (get_map_v1).
    try {
      const live = await this.getMapData();
      await writeCachedMap(duid, 'active', { ...live, updatedAt: Date.now() });
      count++;
    } catch (e) {
      this.error('cache active map', e);
    }
    // Each saved (multi-level) map.
    const maps = await this.listMaps().catch(() => []);
    for (const m of maps) {
      try {
        const built = await this.getMapData(m.flag);
        await writeCachedMap(duid, m.flag, { ...built, updatedAt: Date.now() });
        count++;
      } catch (e) {
        this.error(`cache map ${m.flag}`, e);
      }
    }
    return { device: this.getName(), maps: count };
  }

  /** Replace the stored Roborock session and rebuild the cloud transport. */
  async applyCredentials(rriot: unknown, localKey?: string): Promise<void> {
    await this.setStoreValue('rriot', rriot);
    if (localKey) await this.setStoreValue('localKey', localKey);
    try {
      this.cloud?.disconnect();
    } catch {
      /* ignore */
    }
    const duid = this.getData().id;
    const key = (localKey ?? this.getStoreValue('localKey')) as string;
    this.cloud = new RoborockCloudClient(rriot as any, duid, key, (m, ...a) => this.log('[cloud]', m, ...a));
    await this.setAvailable().catch(() => undefined);
    this.log('Roborock-sessie vernieuwd.');
  }

  /** Full raw + decoded status for troubleshooting (side-brush faults, dock errors…). */
  async getDiagnostics(): Promise<any> {
    const out: any = { name: this.getName(), model: this.getStoreValue('model') || '?' };
    let st: any = {};
    try {
      st = await this.query('get_status');
      out.status = st;
    } catch (e) {
      out.status = 'FOUT: ' + (e as Error).message;
    }
    try {
      out.consumable = await this.query('get_consumable');
    } catch (e) {
      out.consumable = 'FOUT: ' + (e as Error).message;
    }
    out.decoded = {
      error_code: st?.error_code,
      fout: errorName(st?.error_code),
      state: st?.state,
      staat: STATE_NAMES[st?.state] ?? String(st?.state ?? ''),
      dock_error: st?.dock_error_status,
      dock_fout: DOCK_ERROR_NAMES[st?.dock_error_status] ?? String(st?.dock_error_status ?? ''),
      batterij: st?.battery,
      water_box: st?.water_box_status,
      in_cleaning: st?.in_cleaning,
    };
    return out;
  }

  async runScene(sceneId: number): Promise<void> {
    const rriot = this.getStoreValue('rriot');
    if (!rriot) throw new Error('Geen account-gegevens beschikbaar voor routines.');
    await executeScene(rriot, sceneId);
    this.homey.setTimeout(() => this.poll().catch(() => undefined), 2000);
  }

  isCleaningNow(): boolean {
    return [5, 11, 16, 17, 18].includes(this.lastState);
  }
  isDockedNow(): boolean {
    return [8, 100, 6, 15].includes(this.lastState);
  }

  // --- plumbing ------------------------------------------------------------

  private async trigger(id: string, tokens: Record<string, unknown>): Promise<void> {
    await this.homey.flow
      .getDeviceTriggerCard(id)
      .trigger(this, tokens)
      .catch((e) => this.error(`trigger ${id}`, e));
  }

  private async safeSet(capability: string, value: unknown): Promise<void> {
    if (!this.hasCapability(capability)) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value as any).catch((e) => this.error(`set ${capability}`, e));
  }

  async onSettings({ changedKeys }: { changedKeys: string[] }): Promise<void> {
    if (changedKeys.includes('ip')) {
      const ip = this.getSetting('ip');
      const localKey: string = this.getStoreValue('localKey');
      if (ip) {
        if (this.local) this.local.setHost(ip);
        else this.local = new RoborockLocalClient(ip, localKey, (m, ...a) => this.log(m, ...a));
        // Re-evaluate transport preference next poll.
        this.preferred = this.getStoreValue('transport') || null;
        await this.setAvailable().catch(() => undefined);
        this.homey.setTimeout(() => this.poll().catch(() => undefined), 500);
      }
    }
    if (changedKeys.includes('poll_interval')) {
      const interval = Math.max(10, Number(this.getSetting('poll_interval')) || 30);
      if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
      this.pollTimer = this.homey.setInterval(() => this.poll(), interval * 1000);
    }
  }

  async onUninit(): Promise<void> {
    this.cleanup();
  }
  async onDeleted(): Promise<void> {
    this.cleanup();
  }
  private cleanup(): void {
    if (this.pollTimer) {
      this.homey.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.targetTimer) {
      this.homey.clearTimeout(this.targetTimer);
      this.targetTimer = null;
    }
    this.local?.disconnect();
    this.cloud?.disconnect();
  }
}

module.exports = RoborockVacuum;

function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: geen antwoord binnen ${Math.round(ms / 1000)} s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
