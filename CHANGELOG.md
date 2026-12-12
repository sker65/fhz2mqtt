# Changelog

## Unreleased

- Receive watchdog: an FHZ that hangs with its port open (no radio frames, no answers) is
  re-initialised after `--silence-timeout` minutes without radio (default 15, `0` = off), as a
  restart would do. Before, such a hang went unnoticed for weeks.
- `connected` is `2` only once the FHZ answers after opening, and drops to `1` on radio silence
  until frames arrive again (was: port open).
- `status/last_received`: time of the last radio frame, Home Assistant diagnostic sensor
  _Last received_ on the bridge.
- Log: `fhz answering` / `fhz receiving` after opening, `fht <addr> heard again after …` after
  more than 30 minutes, a missing free-buffer answer once (not only when sending) and its return,
  and one line instead of one per thermostat when several are silent because nothing is received.

## 0.6.0

- `--serialport tcp://<host>:<port>`: FHZ behind a serial-to-network converter (Lantronix XPort,
  ser2net, ...) over raw TCP, with reconnect and TCP keepalive.
- Home Assistant app (Supervisor / Home Assistant OS): add this repository to the app store and
  install **FHZ2MQTT**; it uses the Mosquitto broker app by itself.

## 0.5.0

- `fht/<addr>/pending`: `true` while a command for the thermostat is queued or not confirmed yet
  (until the FHT confirms it or the queue gives up), Home Assistant binary sensor _Pending_. Shows
  that a change is on its way during the FHT's receive window delay.

## 0.4.1

- Release workflow: GitHub Actions publish to npm (trusted publishing via OIDC, token as fallback)
  with provenance and create the GitHub release; tags with or without `v`.
- CI workflow (lint and tests on Node 20, 22, 24); `index.js` is executable; `package.json` names the
  author. No functional changes.

## 0.4.0

- `fht/<addr>/last_seen`: time of the last message from the thermostat (at most once a minute),
  Home Assistant diagnostic timestamp sensor. Home Assistant does not rewrite unchanged MQTT
  states, so their `last_reported` is no "last heard".

## 0.3.0

- Retries only if the thermostat was heard after sending; a silent thermostat's command still
  sits in the FHZ buffer and is not stacked again.
- Free FHT buffer published as `fhtbuf` (HA diagnostic sensor), polled every 5 minutes, with a
  warning when it stays occupied while nothing is pending.
- Compose example: `/dev` mount and cgroup rule, the FHZ survives a replug.

## 0.2.0

- FHT command queue like FHEM's `fhtsoftbuffer`: checks the FHZ's free FHT buffer before sending
  (`--fht-buffer-check`), resends unconfirmed commands (`--fht-retries`, `--fht-retry-after`),
  a newer command replaces a pending one of the same kind.
- License: MIT.

## 0.1.0

- First release: FHZ1000 PC / FHZ1300 PC serial protocol, FHT80b status and commands
  (`desired-temp`, `mode`, `day-temp`, `night-temp`, `windowopen-temp`, `sync-time`, `refresh`),
  Home Assistant device discovery, `--only`, `--fht-code`, Docker image.
