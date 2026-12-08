'use strict';

function findDevice(homey, deviceId) {
  const driver = homey.drivers.getDriver('vacuum');
  return driver.getDevices().find((d) => d.getData().id === deviceId) || null;
}

function mapFlag(v) {
  if (v === undefined || v === null || v === '' || Number(v) < 0) return undefined;
  return Number(v);
}

module.exports = {
  async getMap({ homey, query }) {
    const device = findDevice(homey, query.deviceId);
    if (!device) throw new Error('Apparaat niet gevonden');
    // Read the locally cached map (refreshed via the "Roborock verbinden" widget).
    return device.getCachedMapData(mapFlag(query.mapFlag));
  },

  async cleanSegment({ homey, body }) {
    const device = findDevice(homey, body.deviceId);
    if (!device) throw new Error('Apparaat niet gevonden');
    if (body.segmentId === 'full') return device.startCleaning();
    return device.cleanRoom(Number(body.segmentId), Number(body.passes) || 1, mapFlag(body.mapFlag));
  },
};
