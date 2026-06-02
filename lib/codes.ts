'use strict';

/**
 * Roborock code mappings + normalisation helpers.
 * Aligned with the current python-roborock (v2.x) v1 code mappings — the Qrevo
 * a75 / Qrevo Master a117 use the QRevo fan/mop sets (incl. smart_mode=110).
 * The wire protocol itself is unchanged from older versions.
 */

// --- replace-time constants (seconds) -------------------------------------
export const MAIN_BRUSH_REPLACE_TIME = 1080000;
export const SIDE_BRUSH_REPLACE_TIME = 720000;
export const FILTER_REPLACE_TIME = 540000;
export const SENSOR_DIRTY_REPLACE_TIME = 108000;

// --- vacuum state ---------------------------------------------------------
export const STATE_NAMES: Record<number, string> = {
  0: 'Onbekend',
  1: 'Opstarten',
  2: 'Lader losgekoppeld',
  3: 'Inactief',
  4: 'Afstandsbediening',
  5: 'Schoonmaken',
  6: 'Naar dock',
  7: 'Handmatig',
  8: 'Opladen',
  9: 'Oplaadprobleem',
  10: 'Gepauzeerd',
  11: 'Spot-reiniging',
  12: 'Fout',
  13: 'Uitschakelen',
  14: 'Updaten',
  15: 'Dockt aan',
  16: 'Naar doel',
  17: 'Zone schoonmaken',
  18: 'Kamer schoonmaken',
  22: 'Stofbak legen',
  23: 'Mop wassen',
  26: 'Naar mopwas',
  28: 'In gesprek',
  29: 'Kaart maken',
  30: 'Eierjacht',
  32: 'Patrouille',
  33: 'Mop aankoppelen',
  34: 'Mop loskoppelen',
  100: 'Volledig opgeladen',
  101: 'Offline',
  103: 'Vergrendeld',
  202: 'Drogen stoppen',
  6301: 'Dweilen',
  6302: 'Mop reinigen',
  6303: 'Mop dweilen',
  6304: 'Kamer dweilen',
  6305: 'Kamer mop reinigen',
  6306: 'Kamer mop dweilen',
  6307: 'Zone dweilen',
  6308: 'Zone mop reinigen',
  6309: 'Zone mop dweilen',
  6310: 'Mopdoek wassen op dock',
};

const CLEANING_CODES = new Set([5, 11, 16, 17, 18, 6301, 6303, 6304, 6306, 6307, 6309]);
const DOCKED_CODES = new Set([6, 15, 22, 23, 26, 33, 34, 202, 6302, 6305, 6308, 6310]);

/** Maps a Roborock state code to Homey's `vacuumcleaner_state` enum. */
export function stateToHomey(code: number | undefined): string {
  if (code === undefined) return 'stopped';
  if (code === 8 || code === 9 || code === 100) return 'charging';
  if (code === 11) return 'spot_cleaning';
  if (CLEANING_CODES.has(code) || code === 1 || code === 4 || code === 7 || code === 29 || code === 32) {
    return 'cleaning';
  }
  if (DOCKED_CODES.has(code)) return 'docked';
  return 'stopped';
}

/** Codes that mean the robot is actively cleaning (for conditions/flows). */
export function isCleaning(code: number | undefined): boolean {
  return code !== undefined && CLEANING_CODES.has(code);
}
export function isDocked(code: number | undefined): boolean {
  return code !== undefined && (code === 8 || code === 100 || DOCKED_CODES.has(code));
}

// --- errors ---------------------------------------------------------------
export const ERROR_NAMES: Record<number, string> = {
  0: 'Geen',
  1: 'Lidar geblokkeerd',
  2: 'Bumper vast',
  3: 'Wielen zweven',
  4: 'Valsensorfout',
  5: 'Hoofdborstel vast',
  6: 'Zijborstel vast',
  7: 'Wielen vast',
  8: 'Robot vastgelopen',
  9: 'Geen stofbak',
  10: 'Filter nat of geblokkeerd',
  11: 'Sterk magnetisch veld',
  12: 'Batterij laag',
  13: 'Oplaadfout',
  14: 'Batterijfout',
  15: 'Wandsensor vuil',
  16: 'Robot scheef',
  17: 'Zijborstelfout',
  18: 'Ventilatorfout',
  19: 'Dock zonder stroom',
  20: 'Optische sensor vuil',
  21: 'Verticale bumper ingedrukt',
  22: 'Dock-locatorfout',
  23: 'Terugkeer naar dock mislukt',
  24: 'No-go-zone gedetecteerd',
  25: 'Camerafout',
  26: 'Wandsensorfout',
  27: 'VibraRise vast',
  28: 'Robot op tapijt',
  29: 'Filter geblokkeerd',
  30: 'Onzichtbare wand gedetecteerd',
  31: 'Kan tapijt niet oversteken',
  32: 'Interne fout',
  38: 'Controleer schoonwatertank',
  39: 'Controleer vuilwatertank',
  40: 'Herinstalleer waterfilter',
  41: 'Schoonwatertank leeg',
  42: 'Controleer waterfilter',
  44: 'Reinig dock-waterfilter',
  48: 'Watertoevoerfout',
  49: 'Waterafvoerfout',
  51: 'Temperatuurbeveiliging',
  52: 'Wasplaatfout',
  53: 'Wasplaat-watertank vol',
  54: 'Waterwagen losgeraakt',
  55: 'Controleer wasplaat',
  56: 'Audiofout',
};
export function errorName(code: number | undefined): string {
  if (code === undefined || code === null) return 'Onbekend';
  return ERROR_NAMES[code] ?? `Fout ${code}`;
}

export const DOCK_ERROR_NAMES: Record<number, string> = {
  0: 'OK',
  34: 'Verstopping',
  38: 'Watertank leeg',
  39: 'Vuilwatertank vol',
};

// --- fan speed (modern QRevo / S8 / Saros superset) -----------------------
export const FAN_CODE_TO_KEY: Record<number, string> = {
  101: 'quiet',
  102: 'balanced',
  103: 'turbo',
  104: 'max',
  105: 'off',
  106: 'custom',
  108: 'max_plus',
  110: 'smart_mode',
};
export const FAN_KEY_TO_CODE: Record<string, number> = {
  quiet: 101,
  balanced: 102,
  turbo: 103,
  max: 104,
  off: 105,
  custom: 106,
  max_plus: 108,
  smart_mode: 110,
};

// --- mop / water intensity (QRevo set: off/low/medium/high) ---------------
export const MOP_INTENSITY_CODE_TO_KEY: Record<number, string> = {
  200: 'off',
  201: 'low',
  202: 'medium',
  203: 'high',
  204: 'custom',
  207: 'custom',
  209: 'smart_mode',
};
export const MOP_INTENSITY_KEY_TO_CODE: Record<string, number> = {
  off: 200,
  low: 201,
  medium: 202,
  high: 203,
  custom: 204,
  smart_mode: 209,
};

// --- mop mode / route -----------------------------------------------------
export const MOP_MODE_CODE_TO_KEY: Record<number, string> = {
  300: 'standard',
  301: 'deep',
  302: 'custom',
  303: 'deep_plus',
  304: 'fast',
  306: 'smart_mode',
};
export const MOP_MODE_KEY_TO_CODE: Record<string, number> = {
  standard: 300,
  deep: 301,
  custom: 302,
  deep_plus: 303,
  fast: 304,
  smart_mode: 306,
};

// --- numeric helpers ------------------------------------------------------
function pctLeft(workTime: number | undefined, replace: number): number | null {
  if (typeof workTime !== 'number') return null;
  const left = Math.max(0, replace - workTime);
  return Math.round((left / replace) * 100);
}

export interface NormalizedStatus {
  homeyState: string;
  battery: number | null;
  fanKey: string | null;
  fanCode: number | null;
  errorCode: number;
  errorName: string;
  cleanAreaM2: number | null;
  cleanTimeMin: number | null;
  charging: boolean;
  docked: boolean;
  mopIntensityKey: string | null;
  mopModeKey: string | null;
}

export function normalizeStatus(raw: any): NormalizedStatus {
  const state: number | undefined = raw?.state;
  const fanCode: number | undefined = raw?.fan_power;
  const waterCode: number | undefined = raw?.water_box_mode;
  const mopModeCode: number | undefined = raw?.mop_mode;
  const errorCode: number = raw?.error_code ?? 0;
  return {
    homeyState: stateToHomey(state),
    battery: typeof raw?.battery === 'number' ? raw.battery : null,
    fanKey: fanCode !== undefined ? FAN_CODE_TO_KEY[fanCode] ?? null : null,
    fanCode: fanCode ?? null,
    errorCode,
    errorName: errorName(errorCode),
    cleanAreaM2: typeof raw?.clean_area === 'number' ? Math.round(raw.clean_area / 100000) / 10 : null,
    cleanTimeMin: typeof raw?.clean_time === 'number' ? Math.round(raw.clean_time / 60) : null,
    charging: state === 8 || state === 100,
    docked: isDocked(state),
    mopIntensityKey: waterCode !== undefined ? MOP_INTENSITY_CODE_TO_KEY[waterCode] ?? null : null,
    mopModeKey: mopModeCode !== undefined ? MOP_MODE_CODE_TO_KEY[mopModeCode] ?? null : null,
  };
}

export interface NormalizedConsumable {
  filterPct: number | null;
  mainBrushPct: number | null;
  sideBrushPct: number | null;
  sensorPct: number | null;
}
export function normalizeConsumable(raw: any): NormalizedConsumable {
  return {
    filterPct: pctLeft(raw?.filter_work_time, FILTER_REPLACE_TIME),
    mainBrushPct: pctLeft(raw?.main_brush_work_time, MAIN_BRUSH_REPLACE_TIME),
    sideBrushPct: pctLeft(raw?.side_brush_work_time, SIDE_BRUSH_REPLACE_TIME),
    sensorPct: pctLeft(raw?.sensor_dirty_time, SENSOR_DIRTY_REPLACE_TIME),
  };
}
