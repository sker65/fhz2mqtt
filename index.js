#!/usr/bin/env node

import {SerialPort} from 'serialport';
import {createAdapter, createLogger, runDiscovery, autoAddress} from 'mqtt-interfaces-core';
import config from './config.js';
import pkg from './package.json' with {type: 'json'};
import {FrameDecoder, encodeFrame} from './lib/frame.js';
import {FHTBUF, WRITE_GAP_MS, initSequence, parseFhzAnswer} from './lib/fhz.js';
import {FhtQueue} from './lib/fht-queue.js';
import {FhtDecoder, fhtCommand, parseFhtFrame} from './lib/fht.js';
import {discoveryModel} from './lib/hadiscovery.js';
import {handle as handleInstall} from './lib/install.js';
import {discoveryHint} from './lib/discovery.js';
import {TcpPort, parseTcpAddress} from './lib/transport.js';
import {RxWatch, duration} from './lib/rx-watch.js';

// --discover / --serialport auto, before the installer so --install persists the by-id path
if (config.discover || config.serialport === 'auto') {
    const discoveryLog = createLogger({envPrefix: config.$envPrefix || 'FHZ2MQTT', level: config.verbosity});
    const hint = discoveryHint();
    if (config.discover) {
        await runDiscovery({hint, config, log: discoveryLog}); // prints and exits
    }
    try {
        config.serialport = await autoAddress(hint, {config, log: discoveryLog});
    } catch (err) {
        discoveryLog.error('--serialport auto:', err.message);
        process.exit(1);
    }
}

let tcpAddress = null;
try {
    tcpAddress = parseTcpAddress(config.serialport);
} catch (err) {
    console.error('--serialport:', err.message);
    process.exit(1);
}

handleInstall(config);

const RECONNECT_MS = 10000;
const DISCOVERY_DELAY_MS = 2000;
const QUEUE_CHECK_MS = 30000; // FHEM's softbuffer timer
const FHTBUF_TIMEOUT_MS = 2000;
const BUFFER_WATCH_MS = 5 * 60000; // poll the free FHT buffer also when nothing is queued
const BUFFER_STUCK_MS = 30 * 60000;
const LAST_SEEN_MS = 60000; // publish last_seen / last_received at most once a minute
const HEARD_AGAIN_MS = 30 * 60000; // log a thermostat heard again after this long
const ANSWER_TIMEOUT_MS = 10000; // the FHZ answers the init sequence within this after opening
const SILENCE_CHECK_MS = 60000;

const retries = Number(config.fhtRetries);
const retryAfter = Number(config.fhtRetryAfter);
if (!Number.isInteger(retries) || retries < 0 || retries > 5) {
    console.error('--fht-retries must be 0 ... 5');
    process.exit(1);
}
if (!Number.isFinite(retryAfter) || retryAfter < 120) {
    console.error('--fht-retry-after must be at least 120 seconds (the FHT listens about every 2 minutes)');
    process.exit(1);
}
const silenceTimeout = Number(config.silenceTimeout);
if (!Number.isFinite(silenceTimeout) || silenceTimeout < 0 || (silenceTimeout > 0 && silenceTimeout < 5)) {
    console.error('--silence-timeout must be 0 (off) or at least 5 minutes');
    process.exit(1);
}

const only = config.only
    ? new Set(
          String(config.only)
              .split(',')
              .map((a) => a.trim().toLowerCase())
              .filter(Boolean),
      )
    : null;
const handled = (address) => !only || only.has(address);

/** FHT addresses heard (or restored from retained status) → discovery */
const seen = new Set(only || []);
let discoveryTimer = null;

const adapter = createAdapter({
    pkg,
    config,
    deviceLabel: 'fhz',
    info: {fhz: config.serialport},
    discovery: () =>
        discoveryModel({name: config.name, adapter: pkg.name, addresses: seen, jsonPayloads: config.jsonPayloads}),
    subscriptions: {
        // retained status from an earlier run keeps the thermostats announced after a restart
        'status/fht/+/+': ([address]) => addSeen(address),
    },
    onSet: handleSet,
    onShutdown: () => {
        stopped = true;
        clearTimeout(reconnectTimer);
        clearInterval(queueTimer);
        clearInterval(bufferTimer);
        clearInterval(silenceTimer);
        clearTimeout(answerTimer);
        if (port?.isOpen) {
            return new Promise((resolve) => port.close(() => resolve()));
        }
    },
});
const {log, pubStatus} = adapter;

function addSeen(address) {
    if (!handled(address) || seen.has(address)) {
        return;
    }
    seen.add(address);
    clearTimeout(discoveryTimer);
    discoveryTimer = setTimeout(() => {
        adapter.markDiscoveryDirty();
        adapter.publishDiscovery();
    }, DISCOVERY_DELAY_MS);
    publishPending();
}

/** `pending` per FHT: a command is queued or not confirmed yet. Published on change only. */
const pendingShown = new Map();

function publishPending() {
    for (const address of seen) {
        const pending = fhtQueue.pending(address);
        if (pendingShown.get(address) !== pending) {
            pendingShown.set(address, pending);
            pubStatus(`fht/${address}/pending`, pending);
        }
    }
}

async function handleSet(parts, value) {
    if (parts[0] !== 'fht' || parts.length !== 3) {
        throw new Error('unknown item ' + parts.join('/'));
    }
    const address = parts[1].toLowerCase();
    if (!handled(address)) {
        throw new Error(`fht ${address} is not in --only`);
    }
    const [, data] = fhtCommand(address, parts[2], value);
    const label = `${parts[2]}${value === '' || value === undefined ? '' : ' ' + value}`;
    const replaced = fhtQueue.add(address, data, label);
    if (replaced) {
        log.info(`fht ${address} ${label} replaces pending ${replaced.label}`);
    }
    publishPending();
    pump();
}

/*
 * FHT commands go through a queue (FHEM's fhtsoftbuffer): only as much as fits into the FHZ's
 * free FHT buffer goes out, unconfirmed commands are resent up to --fht-retries times.
 */
const fhtQueue = new FhtQueue({retries, retryAfterMs: retryAfter * 1000});
const queueTimer = setInterval(() => pump(), QUEUE_CHECK_MS);
const bufferTimer = config.fhtBufferCheck ? setInterval(() => watchBuffer(), BUFFER_WATCH_MS) : null;
let pumping = false;
let bufferWaiter = null;

/*
 * Free FHT buffer, published as `fhtbuf`. Its largest value seen is taken as the empty buffer.
 * Staying below that for long while the bridge waits for nothing means commands are stuck in the
 * FHZ for a thermostat that does not fetch them (no battery, out of range, not paired).
 */
let bufferEmpty = 0;
let bufferLowSince = null;
let bufferWarned = false;
let bufferSilentSince = null; // the FHZ stopped answering the buffer query

/** Answer to the free-buffer query, null if none came. Logs only the transitions. */
function bufferAnswer(free, now) {
    if (free === null) {
        if (bufferSilentSince === null) {
            bufferSilentSince = now;
            log.warn('fhz does not report its free FHT buffer');
        }
        return;
    }
    if (bufferSilentSince !== null) {
        log.info(`fhz reports its free FHT buffer again after ${duration(now - bufferSilentSince)}`);
        bufferSilentSince = null;
    }
    noteBuffer(free, now);
}

function noteBuffer(free, now) {
    pubStatus('fhtbuf', free);
    bufferEmpty = Math.max(bufferEmpty, free);
    if (free >= bufferEmpty || fhtQueue.length) {
        bufferLowSince = null;
        bufferWarned = false;
        return;
    }
    bufferLowSince ??= now;
    if (!bufferWarned && now - bufferLowSince >= BUFFER_STUCK_MS) {
        bufferWarned = true;
        log.warn(
            `fhz FHT buffer: ${bufferEmpty - free} bytes still occupied after ${Math.round(
                (now - bufferLowSince) / 60000,
            )} min with nothing pending; a thermostat does not fetch its commands`,
        );
    }
}

async function watchBuffer() {
    if (pumping || !port?.isOpen) {
        return;
    }
    pumping = true;
    try {
        bufferAnswer(await readFhtBuffer(), Date.now());
    } finally {
        pumping = false;
    }
}

function readFhtBuffer() {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            bufferWaiter = null;
            resolve(null);
        }, FHTBUF_TIMEOUT_MS);
        bufferWaiter = (free) => {
            clearTimeout(timer);
            bufferWaiter = null;
            resolve(free);
        };
        send(...FHTBUF);
    });
}

async function pump() {
    if (pumping || !fhtQueue.length || !port?.isOpen) {
        return;
    }
    pumping = true;
    try {
        let free = Infinity;
        if (config.fhtBufferCheck && fhtQueue.hasDue(Date.now())) {
            free = await readFhtBuffer();
            bufferAnswer(free, Date.now());
            if (free === null) {
                free = Infinity; // send without the check
            } else {
                log.debug(`fhz FHT buffer ${free} bytes free, ${fhtQueue.length} queued`);
            }
        }
        const now = Date.now();
        const {send: due, expired} = fhtQueue.take(free, now);
        // several thermostats silent and nothing received at all: the receiver, not the thermostats
        const silent = expired.filter((e) => e.reason === 'silent');
        const quiet = rx.lastRadio === null ? null : now - rx.lastRadio;
        const deaf = new Set(silent.map((e) => e.address)).size > 1 && (quiet === null || quiet >= retryAfter * 1000);
        if (deaf) {
            log.warn(
                `fht ${silent.map((e) => `${e.address} ${e.label}`).join(', ')}: not resending, no thermostat heard ` +
                    (quiet === null ? 'since start' : `for ${duration(quiet)}`) +
                    ', the FHZ receives nothing',
            );
        }
        for (const e of expired) {
            if (deaf && e.reason === 'silent') {
                continue; // in the line above
            }
            log.warn(
                e.reason === 'silent'
                    ? `fht ${e.address} ${e.label}: thermostat not heard since sending, not resending (the FHZ still holds it)`
                    : `fht ${e.address} ${e.label}: no confirmation after ${e.sends} sends, giving up`,
            );
        }
        if (expired.length) {
            publishPending();
        }
        for (const e of due) {
            log.info(`fht ${e.address} ${e.label}${e.sends > 1 ? ` (retry ${e.sends - 1})` : ''}`);
            send('04', e.data);
        }
        if (fhtQueue.hasDue(Date.now())) {
            log.info(`fhz FHT buffer full, ${fhtQueue.length} command(s) waiting`);
        }
    } finally {
        pumping = false;
    }
}

/*
 * Serial port (or tcp:// connection to a serial-to-network converter) and write queue. The FHZ discards frames that follow each other closer than
 * 250 ms; it queues FHT commands itself until the thermostat's receive window.
 */
let port = null;
let stopped = false;
let reconnectTimer = null;
const queue = [];
let writing = false;
const frames = new FrameDecoder({onBad: (why, hex) => log.debug(`fhz < ${why}: ${hex}`)});
const fht = new FhtDecoder();
const lastSeen = new Map();
const rx = new RxWatch({silentMs: silenceTimeout * 60000});
let lastReceivedShown = 0;
let answerTimer = null;
const silenceTimer = setInterval(() => checkSilence(), SILENCE_CHECK_MS);

/** Publish `connected` from what the FHZ did, not from the port being open. */
function updateConnected() {
    adapter.setDeviceConnected(rx.connected());
}

/** A radio frame came in: the receiver works. */
function onRadio(now) {
    const {first, gapMs} = rx.radio(now);
    if (first) {
        log.info(`fhz receiving${gapMs !== null && gapMs >= HEARD_AGAIN_MS ? ` again after ${duration(gapMs)}` : ''}`);
    }
    if (now - lastReceivedShown >= LAST_SEEN_MS) {
        lastReceivedShown = now;
        pubStatus('last_received', new Date(now).toISOString());
    }
}

/*
 * Receive watchdog: thermostats send every few minutes, so radio silence means the FHZ hangs
 * (the port stays open, nothing arrives). Reopening sends the init sequence again, which brings
 * it back, as a restart would.
 */
function checkSilence() {
    const silentMs = rx.silent(Date.now(), seen.size > 0);
    if (!silentMs || !port?.isOpen) {
        return;
    }
    log.warn(`fhz silent for ${duration(silentMs)}, re-initialising`);
    updateConnected();
    port.close((err) => {
        if (err) {
            log.warn('fhz close:', err.message);
            scheduleReconnect();
        }
    });
}

function send(fn, data) {
    queue.push(encodeFrame(fn, data));
    drain();
}

function drain() {
    if (writing || !queue.length || !port?.isOpen) {
        return;
    }
    writing = true;
    const frame = queue.shift();
    log.debug('fhz >', frame.toString('hex'));
    port.write(frame, (err) => err && log.warn('fhz write:', err.message));
    setTimeout(() => {
        writing = false;
        drain();
    }, WRITE_GAP_MS);
}

function onFrame(frame) {
    log.debug('fhz <', frame);
    if (rx.answer()) {
        clearTimeout(answerTimer);
        log.info('fhz answering');
    }
    const answer = parseFhzAnswer(frame);
    if (answer) {
        updateConnected();
        log.debug('fhz answer', JSON.stringify(answer));
        if (answer.fhtbuf !== undefined && bufferWaiter) {
            bufferWaiter(answer.fhtbuf);
        }
        return;
    }
    const msg = parseFhtFrame(frame);
    if (!msg?.fromFhz) {
        onRadio(Date.now()); // FS20, HMS and other FHTs count too: the receiver works
    }
    updateConnected();
    if (!msg) {
        return; // FS20, HMS, ... are not ours
    }
    if (!handled(msg.address)) {
        return;
    }
    addSeen(msg.address);
    if (!msg.fromFhz) {
        const now = Date.now();
        fhtQueue.heard(msg.address, now);
        const prev = lastSeen.get(msg.address);
        if (prev !== undefined && now - prev >= HEARD_AGAIN_MS) {
            log.info(`fht ${msg.address} heard again after ${duration(now - prev)}`);
        }
        // Home Assistant does not rewrite unchanged MQTT states, so "last heard" needs its own item
        if (now - (prev ?? 0) >= LAST_SEEN_MS) {
            lastSeen.set(msg.address, now);
            pubStatus(`fht/${msg.address}/last_seen`, new Date(now).toISOString());
        }
    }
    const confirmed = msg.confirm ? fhtQueue.confirm(msg.address, msg.cmdRaw, msg.value) : [];
    for (const e of confirmed) {
        log.debug(`fht ${e.address} ${e.label} confirmed`);
    }
    for (const {field, val, retain} of fht.decode(msg)) {
        pubStatus(`fht/${msg.address}/${field}`, val, retain === false ? {retain: false} : {});
    }
    if (confirmed.length) {
        publishPending(); // after the new value, so it is there when `pending` goes off
    }
}

function scheduleReconnect() {
    if (stopped || reconnectTimer) {
        return;
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        open();
    }, RECONNECT_MS);
}

function open() {
    port = tcpAddress
        ? new TcpPort(tcpAddress)
        : new SerialPort({path: config.serialport, baudRate: 9600, autoOpen: false});
    port.on('data', (chunk) => frames.push(chunk).forEach(onFrame));
    port.on('close', () => {
        log.warn('fhz closed', config.serialport);
        clearTimeout(answerTimer);
        rx.closed();
        updateConnected();
        bufferSilentSince = null;
        queue.length = 0;
        fhtQueue.resetSent(); // the FHZ may have lost its buffer: send pending commands again
        // a replugged FHZ reports a different free size at first (42 instead of 74 on an FHZ1300)
        bufferEmpty = 0;
        bufferLowSince = null;
        scheduleReconnect();
    });
    port.on('error', (err) => log.warn('fhz error:', err.message));
    port.open((err) => {
        if (err) {
            log.warn('fhz open:', err.message);
            adapter.setDeviceConnected(false);
            scheduleReconnect();
            return;
        }
        log.info('fhz opened', config.serialport);
        rx.opened(Date.now());
        // connected follows once the FHZ answers the init sequence
        answerTimer = setTimeout(() => log.warn('fhz opened but does not answer'), ANSWER_TIMEOUT_MS);
        for (const [fn, data] of initSequence({fhtCode: config.fhtCode})) {
            send(fn, data);
        }
        pump();
        if (config.fhtBufferCheck) {
            setTimeout(() => watchBuffer(), 5000);
        }
    });
}

adapter.start();
open();
