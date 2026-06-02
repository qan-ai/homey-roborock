'use strict';

import Homey from 'homey';

export default class RoborockApp extends Homey.App {
  async onInit(): Promise<void> {
    this.log('Roborock (lokaal) app gestart');
    this.registerMapWidget();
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
    } catch (e) {
      this.error('widget autocomplete', e);
    }
  }
}

module.exports = RoborockApp;
