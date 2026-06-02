'use strict';

function findDevice(homey, deviceId) {
  const driver = homey.drivers.getDriver('vacuum');
  return driver.getDevices().find((d) => d.getData().id === deviceId) || null;
}

module.exports = {
  async getMap({ homey, query }) {
    const device = findDevice(homey, query.deviceId);
    if (!device) throw new Error('Apparaat niet gevonden');
    return device.getMapData();
  },

  async cleanSegment({ homey, body }) {
    const device = findDevice(homey, body.deviceId);
    if (!device) throw new Error('Apparaat niet gevonden');
    if (body.segmentId === 'full') return device.startCleaning();
    return device.cleanRoom(Number(body.segmentId), Number(body.passes) || 1);
  },
};
