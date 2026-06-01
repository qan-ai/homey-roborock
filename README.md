# Homey – Roborock (local)

A Homey Pro app for **Roborock** robot vacuums that talks to them **locally first**
(TCP `58867`, AES-encrypted) and **falls back to the Roborock cloud (MQTT)** for
models that don't answer locally — notably the **Qrevo Master (a117)**.

Built as a dependency-light TypeScript port of the
[`python-roborock`](https://github.com/Python-roborock/python-roborock) protocol
(message framing, AES, cloud auth). Verified live against a Qrevo (a75) and a
Qrevo Master (a117).

## Why this app
The official / community Roborock apps fail on accounts that require **two-factor
(e-mail code) login** and on some newer Qrevo models. This app pairs via the
**e-mail verification code** flow and auto-selects the working transport per robot.

## Features
- **Pairing** with your Roborock account (e-mail + verification code).
- **Local-first** control with automatic **cloud (MQTT) fallback**, remembered per device.
- Capabilities: vacuum state, battery (+ low alarm), suction power, status/error
  message, cleaned area & time, and filter / main-brush / side-brush / sensor life (%).
- Flow cards: start / pause / stop / dock / locate, set suction power, **clean a room**
  (by name), reset a consumable; triggers for status change, cleaning finished,
  error, returned to dock; conditions for cleaning / docked.

## How it works
- **Local protocol** (`lib/message.ts`, `lib/local-client.ts`): `1.0` header +
  seq/random/timestamp/protocol + AES-128-ECB payload (key =
  `md5(encodeTimestamp(ts) + localKey + SALT)`) + CRC32.
- **Cloud protocol** (`lib/cloud-client.ts`): MQTT over TLS to the account's broker,
  same AES framing, request protocol 101 / response 102.
- **Pairing/keys** (`lib/web-api.ts`): Roborock Web-API login (`getUrlByEmail`,
  `sendEmailCode`, `loginWithCode`) + Hawk-signed `getHomeData` to fetch each
  vacuum's `local_key`, model and rooms. `rriot` creds are stored on-device for the
  cloud fallback; nothing sensitive lives in this repo.
- **Code mappings** (`lib/codes.ts`): state / error / fan-speed (incl. `smart_mode`)
  aligned with current `python-roborock` v1 mappings.

## Develop
```bash
npm install
npx tsc                 # type-check / build to .homeybuild
homey app validate -l publish
homey app install       # install on your Homey Pro
```

Tested models: Roborock **Qrevo (a75)** — local; **Qrevo Master (a117)** — cloud.

> Not affiliated with Roborock. Use at your own risk.
