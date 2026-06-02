'use strict';

import Homey from 'homey';
import type { PairSession } from 'homey/lib/Driver';
import { RoborockWebApi } from '../../lib/web-api';
import { discoverIps } from '../../lib/discovery';
import type RoborockVacuum from './device';

interface PreparedDevice {
  name: string;
  data: { id: string };
  store: {
    localKey: string;
    model: string;
    productId: string;
    rriot: unknown;
    rooms: { id: number | string; name: string }[];
  };
  settings: { ip: string; poll_interval: number };
}

export default class RoborockDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.registerFlow();
    this.log('Roborock driver gestart');
  }

  private dev(args: any): RoborockVacuum {
    return args.device as RoborockVacuum;
  }

  private registerFlow(): void {
    const f = this.homey.flow;

    f.getActionCard('start_cleaning').registerRunListener((args) => this.dev(args).startCleaning());
    f.getActionCard('pause').registerRunListener((args) => this.dev(args).pauseCleaning());
    f.getActionCard('stop').registerRunListener((args) => this.dev(args).stopCleaning());
    f.getActionCard('return_to_dock').registerRunListener((args) => this.dev(args).returnToDock());
    f.getActionCard('locate').registerRunListener((args) => this.dev(args).locate());

    f.getActionCard('set_fan_power').registerRunListener((args) => this.dev(args).setFanPower(args.fan));
    f.getActionCard('set_mop_intensity').registerRunListener((args) => this.dev(args).setMopIntensity(args.level));
    f.getActionCard('set_mop_mode').registerRunListener((args) => this.dev(args).setMopMode(args.mode));
    f.getActionCard('reset_consumable').registerRunListener((args) =>
      this.dev(args).resetConsumable(args.consumable),
    );

    f.getActionCard('empty_bin').registerRunListener((args) => this.dev(args).emptyBin());
    f.getActionCard('wash_mop').registerRunListener((args) => this.dev(args).washMop());
    f.getActionCard('stop_wash').registerRunListener((args) => this.dev(args).stopWash());
    f.getActionCard('spot_clean').registerRunListener((args) => this.dev(args).spotClean());

    const cleanRoom = f.getActionCard('clean_room');
    cleanRoom.registerRunListener((args) =>
      this.dev(args).cleanRoom(Number(args.room.id), Number(args.passes) || 1),
    );
    cleanRoom
      .getArgument('room')
      .registerAutocompleteListener((query, args) => this.dev(args).roomAutocomplete(query));

    f.getActionCard('clean_rooms').registerRunListener((args) =>
      this.dev(args).cleanRooms(args.rooms, Number(args.passes) || 1),
    );

    f.getActionCard('clean_all').registerRunListener((args) => this.dev(args).startCleaning());

    const runScene = f.getActionCard('run_scene');
    runScene.registerRunListener((args) => this.dev(args).runScene(Number(args.scene.id)));
    runScene
      .getArgument('scene')
      .registerAutocompleteListener((query, args) => this.dev(args).sceneAutocomplete(query));

    f.getConditionCard('is_cleaning').registerRunListener((args) => this.dev(args).isCleaningNow());
    f.getConditionCard('is_docked').registerRunListener((args) => this.dev(args).isDockedNow());
  }

  async onPair(session: PairSession): Promise<void> {
    let api: RoborockWebApi | null = null;
    let prepared: PreparedDevice[] = [];

    session.setHandler('request_code', async (data: { email: string }): Promise<boolean> => {
      const email = (data.email || '').trim();
      if (!email) throw new Error('Vul je Roborock e-mailadres in.');
      api = new RoborockWebApi(email);
      await api.requestCode();
      return true;
    });

    session.setHandler('code_login', async (data: { code: string }): Promise<boolean> => {
      if (!api) throw new Error('Vraag eerst een code aan.');
      const code = (data.code || '').trim();
      if (!code) throw new Error('Vul de code uit je e-mail in.');

      const userData = await api.codeLogin(code);
      const home = await api.getHomeData(userData);
      const devices = [...home.devices, ...home.receivedDevices];
      if (devices.length === 0) throw new Error('Geen Roborock-apparaten in dit account gevonden.');

      const products = new Map(home.products.map((p) => [p.id, p]));
      let ipMap = new Map<string, string>();
      try {
        ipMap = await discoverIps(5000);
      } catch {
        /* best-effort */
      }

      prepared = devices.map((d) => ({
        name: d.name,
        data: { id: d.duid },
        store: {
          localKey: d.localKey,
          model: (d.productId && products.get(d.productId)?.model) || '',
          productId: d.productId || '',
          rriot: userData.rriot,
          rooms: home.rooms || [],
        },
        settings: { ip: ipMap.get(d.duid) || '', poll_interval: 30 },
      }));
      return true;
    });

    session.setHandler('list_devices', async () => prepared);
  }
}

module.exports = RoborockDriver;
