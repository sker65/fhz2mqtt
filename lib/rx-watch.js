/**
 * Is the FHZ alive? Pure bookkeeping for the receive watchdog and the `connected` state.
 *
 * A port that is open says nothing: an FHZ can hang with the port open and then neither answer
 * register reads nor report radio frames. So the bridge counts the FHZ as connected only once it
 * answered after opening, and a known thermostat population that stays silent for `silentMs`
 * means the receiver hangs: the bridge reopens the port, which sends the init sequence again.
 * After such a silence, connected waits for the first radio frame.
 */
export class RxWatch {
    /**
     * @param {object} [o]
     * @param {number} [o.silentMs] radio silence that counts as a hung receiver (0 = never)
     */
    constructor({silentMs = 0} = {}) {
        this.silentMs = silentMs;
        this.openedAt = null;
        this.answered = false;
        this.radioSinceOpen = false;
        this.lastRadio = null;
        this.afterSilence = false;
    }

    /** Port opened (init sequence sent). */
    opened(now) {
        this.openedAt = now;
        this.answered = false;
        this.radioSinceOpen = false;
    }

    /** Port closed. */
    closed() {
        this.openedAt = null;
        this.answered = false;
        this.radioSinceOpen = false;
    }

    /**
     * Any frame from the FHZ: register answer or radio.
     *
     * @returns {boolean} true for the first one since opening
     */
    answer() {
        const first = !this.answered;
        this.answered = true;
        return first;
    }

    /**
     * A radio frame (something the FHZ received, not its own transmission echoed).
     *
     * @returns {{first: boolean, gapMs: number|null}} first since opening; time since the
     *          previous radio frame, null if there was none since start
     */
    radio(now) {
        this.answer();
        const first = !this.radioSinceOpen;
        const gapMs = this.lastRadio === null ? null : now - this.lastRadio;
        this.radioSinceOpen = true;
        this.lastRadio = now;
        this.afterSilence = false;
        return {first, gapMs};
    }

    /** What `connected` should say now. */
    connected() {
        return this.openedAt !== null && this.answered && (this.radioSinceOpen || !this.afterSilence);
    }

    /**
     * Radio silence long enough to reopen the port. Counts from the last radio frame or from
     * opening, whichever is later, so a reopen gets the full time to bring the receiver back.
     *
     * @param {number} now
     * @param {boolean} armed there are thermostats that should be heard
     * @returns {number} ms since the last radio frame (or since the first opening) if silent, else 0
     */
    silent(now, armed) {
        if (!armed || !this.silentMs || this.openedAt === null) {
            return 0;
        }
        const since = Math.max(this.lastRadio ?? -Infinity, this.openedAt);
        if (now - since < this.silentMs) {
            return 0;
        }
        this.afterSilence = true;
        return now - (this.lastRadio ?? this.openedAt);
    }
}

/** Rough human duration: `45 s`, `12 min`, `5 h`, `20 d`. */
export function duration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 120) {
        return `${s} s`;
    }
    const min = Math.round(s / 60);
    if (min < 120) {
        return `${min} min`;
    }
    const h = Math.round(min / 60);
    if (h < 48) {
        return `${h} h`;
    }
    return `${Math.round(h / 24)} d`;
}
