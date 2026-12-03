// ──────────────────────────────────────────────
// Server-side stop-sequence enforcement
// ──────────────────────────────────────────────
//
// None of the three CLIs expose stop sequences, yet "\n{{user}}:" style stops
// are the standard roleplay guard against the model impersonating the user.
// The scanner watches the visible-text stream, holds back a tail shorter than
// the longest stop string (so a match straddling two chunks is still caught),
// truncates at the first match and tells the caller to abort generation.

export class StopScanner {
    #stops;
    #holdback;
    #buffer = '';
    #done = false;

    /** @param {string[]} stops */
    constructor(stops) {
        this.#stops = (stops ?? []).filter((s) => typeof s === 'string' && s.length > 0);
        this.#holdback = this.#stops.length
            ? Math.max(...this.#stops.map((s) => s.length)) - 1
            : 0;
    }

    get active() {
        return this.#stops.length > 0;
    }

    get matched() {
        return this.#done;
    }

    /**
     * Feed a text delta. Returns { emit, matched }:
     *  - emit: text safe to forward downstream now
     *  - matched: true when a stop sequence fired (emit holds the final text up
     *    to — excluding — the stop string; feed nothing more after this)
     */
    feed(text) {
        if (this.#done) return { emit: '', matched: true };
        if (!this.active) return { emit: text, matched: false };

        this.#buffer += text;
        return this.#drain(false);
    }

    #drain(final) {
        let earliest = -1;
        for (const stop of this.#stops) {
            const idx = this.#buffer.indexOf(stop);
            if (idx !== -1 && (earliest === -1 || idx < earliest)) earliest = idx;
        }

        // A later complete stop must not win while an earlier, longer stop
        // could still complete. With L the maximum stop length, every start
        // before buffer.length - (L - 1) has enough lookahead to decide.
        // This makes the emitted prefix independent of chunk boundaries.
        const safeLength = Math.max(0, this.#buffer.length - this.#holdback);
        if (earliest !== -1 && (final || earliest <= safeLength)) {
            this.#done = true;
            const emit = this.#buffer.slice(0, earliest);
            this.#buffer = '';
            return { emit, matched: true };
        }

        if (final || safeLength > 0) {
            const length = final ? this.#buffer.length : safeLength;
            const emit = this.#buffer.slice(0, length);
            this.#buffer = this.#buffer.slice(length);
            return { emit, matched: false };
        }

        return { emit: '', matched: false };
    }

    /** Resolve pending overlapping matches at EOF, then flush any safe tail. */
    flush() {
        if (this.#done) return '';
        return this.#drain(true).emit;
    }
}

/** Normalise the OpenAI `stop` field (string | string[]) into a bounded list. */
export function extractStops(body) {
    let stops = [];
    if (Array.isArray(body?.stop)) stops = body.stop.filter((s) => typeof s === 'string' && s.length > 0);
    else if (typeof body?.stop === 'string' && body.stop.length > 0) stops = [body.stop];
    return stops.slice(0, 16);
}
