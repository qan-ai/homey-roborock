'use strict';

import Homey from 'homey';

export default class RoborockApp extends Homey.App {
  async onInit(): Promise<void> {
    this.log('Roborock (lokaal) app gestart');
  }
}

module.exports = RoborockApp;
