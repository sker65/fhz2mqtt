import test from 'node:test';
import assert from 'node:assert/strict';
import {RxWatch, duration} from '../lib/rx-watch.js';

const MIN = 60000;

test('connected only once the FHZ answered after opening, not when the port opens', () => {
    const rx = new RxWatch({silentMs: 15 * MIN});
    assert.equal(rx.connected(), false);
    rx.opened(0);
    assert.equal(rx.connected(), false, 'port open, no answer yet');
    assert.equal(rx.answer(), true, 'first answer');
    assert.equal(rx.answer(), false);
    assert.equal(rx.connected(), true);
    rx.closed();
    assert.equal(rx.connected(), false);
});

test('radio silence with known thermostats counts as a hang, from the later of open and last frame', () => {
    const rx = new RxWatch({silentMs: 15 * MIN});
    rx.opened(0);
    rx.answer();
    assert.equal(rx.silent(20 * MIN, false), 0, 'no thermostats known: not armed');
    assert.equal(rx.silent(14 * MIN, true), 0);
    assert.equal(rx.silent(15 * MIN, true), 15 * MIN);

    rx.radio(20 * MIN);
    assert.equal(rx.silent(34 * MIN, true), 0);
    assert.equal(rx.silent(36 * MIN, true), 16 * MIN);

    // a reopen gets the full time, the reported silence still counts from the last frame
    rx.closed();
    rx.opened(40 * MIN);
    assert.equal(rx.silent(50 * MIN, true), 0);
    assert.equal(rx.silent(55 * MIN, true), 35 * MIN);
});

test('after a silence, connected waits for the first radio frame, not just an answer', () => {
    const rx = new RxWatch({silentMs: 15 * MIN});
    rx.opened(0);
    rx.answer();
    rx.radio(1 * MIN);
    assert.ok(rx.silent(20 * MIN, true));
    rx.closed();
    rx.opened(20 * MIN);
    rx.answer();
    assert.equal(rx.connected(), false, 'answers register reads, receiver unproven');
    const {first, gapMs} = rx.radio(21 * MIN);
    assert.equal(first, true);
    assert.equal(gapMs, 20 * MIN);
    assert.equal(rx.connected(), true);
    assert.equal(rx.radio(22 * MIN).first, false);
});

test('silentMs 0 never reports silence', () => {
    const rx = new RxWatch({silentMs: 0});
    rx.opened(0);
    assert.equal(rx.silent(1e9, true), 0);
});

test('radio reports no gap for the very first frame', () => {
    const rx = new RxWatch();
    rx.opened(0);
    assert.deepEqual(rx.radio(5), {first: true, gapMs: null});
    assert.equal(rx.connected(), true, 'a radio frame is an answer too');
});

test('duration rounds to a readable unit', () => {
    assert.equal(duration(45000), '45 s');
    assert.equal(duration(25 * MIN), '25 min');
    assert.equal(duration(5 * 60 * MIN), '5 h');
    assert.equal(duration(20 * 24 * 60 * MIN), '20 d');
});
