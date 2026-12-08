'use strict';

module.exports = {
  async state({ homey }) {
    return { email: homey.app.getRoborockEmail() };
  },

  async requestCode({ homey, body }) {
    await homey.app.requestRoborockCode(body && body.email);
    return { ok: true };
  },

  async login({ homey, body }) {
    return { ok: true, ...(await homey.app.loginAndRefreshMaps(body && body.email, body && body.code)) };
  },

  async refreshMaps({ homey }) {
    return { ok: true, ...(await homey.app.refreshMapsOnly()) };
  },

  async refreshStatus({ homey }) {
    return homey.app.getRefreshStatus();
  },

  async diagnostics({ homey }) {
    const results = await homey.app.collectDiagnostics();
    return { ok: true, results };
  },
};
