// AGY's result counters belong to a conversation, not to one HTTP request.
// See https://antigravity.google/docs/cli/headless ("Read the results").
// Current native-session telemetry reports uncached input separately from
// cache reads. The old stateless adapter assumed inclusive input; callers
// must select that compatibility mode explicitly rather than guess a version.

const COUNTERS = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const count = (value) => Number.isSafeInteger(value) && value >= 0;

/** Preserve missing optional telemetry as unknown, never as a measured zero. */
function snapshot(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!count(raw.input_tokens) || !count(raw.output_tokens)) return null;
    const out = {};
    for (const key of COUNTERS) {
        if (!own(raw, key)) continue;
        if (!count(raw[key])) return null;
        out[key] = raw[key];
    }
    return out;
}

/**
 * Difference between two cumulative snapshots. A regressed/reset counter or
 * invalid baseline makes the delta unknown; clamping would fabricate usage.
 * With no baseline, the caller asserts that this is a new conversation.
 */
export function usageDelta(current, previous = null) {
    const now = snapshot(current);
    if (!now) return null;
    if (previous === null || previous === undefined) return now;
    const before = snapshot(previous);
    if (!before) return null;
    const delta = {};
    for (const key of COUNTERS) {
        if (!own(now, key) || !own(before, key)) continue;
        if (now[key] < before[key]) return null;
        delta[key] = now[key] - before[key];
    }
    return delta;
}

/** Convert one turn, never a cumulative session, to OpenAI usage. */
export function mapAgyTurnUsage(raw, { inputMode = 'uncached' } = {}) {
    if (!['uncached', 'inclusive'].includes(inputMode)) throw new TypeError('Unknown AGY input token accounting mode');
    const usage = snapshot(raw);
    if (!usage) return null;
    const cacheKnown = own(usage, 'cache_read_tokens');
    if (inputMode === 'uncached' && !cacheKnown) return null;
    const cached = cacheKnown ? usage.cache_read_tokens : 0;
    const prompt = usage.input_tokens + (inputMode === 'uncached' ? cached : 0);
    const output = usage.output_tokens;
    if (!count(prompt) || !count(prompt + output) || cached > prompt) return null;
    if (own(usage, 'thinking_tokens') && usage.thinking_tokens > output) return null;
    const result = {
        prompt_tokens: prompt,
        completion_tokens: output,
        total_tokens: prompt + output,
    };
    // Emit a known zero too. Omitting it makes "no cache" indistinguishable
    // from providers which did not report cache usage at all.
    if (cacheKnown) result.prompt_tokens_details = { cached_tokens: cached };
    if (own(usage, 'thinking_tokens')) result.completion_tokens_details = { reasoning_tokens: usage.thinking_tokens };
    return result;
}

function sumSnapshots(values) {
    if (!values.length) return null;
    const result = {};
    for (const key of COUNTERS) {
        if (!values.every((value) => own(value, key))) continue;
        const total = values.reduce((sum, value) => sum + value[key], 0);
        if (!count(total)) return null;
        result[key] = total;
    }
    return snapshot(result);
}

function agrees(a, b) {
    return COUNTERS.every((key) => !own(a, key) || !own(b, key) || a[key] === b[key]);
}

/**
 * One tracker per spawned CLI process/HTTP request. Feed each parsed NDJSON
 * event to observe(). finish() is safe to call more than once and returns:
 * { usage (OpenAI|null), turnUsage (raw|null), cumulativeUsage (raw|null),
 *   lastStepIndex, source, warning }. Persist only cumulativeUsage and
 * lastStepIndex after the caller has established a complete accepted reply.
 *
 * resuming is explicit so a missing baseline never turns an entire resumed
 * conversation into a falsely inflated single-request usage report.
 */
export function createAgyUsageTracker({
    previousUsage = null, previousStepIndex = -1,
    resuming,
    inputMode = 'uncached',
} = {}) {
    if (!['uncached', 'inclusive'].includes(inputMode)) throw new TypeError('Unknown AGY input token accounting mode');
    const boundary = Number.isSafeInteger(previousStepIndex) && previousStepIndex >= 0 ? previousStepIndex : -1;
    const baseline = snapshot(previousUsage);
    resuming ??= previousUsage !== null || boundary >= 0;
    const steps = new Map();
    const missingSteps = new Set();
    let lastStepIndex = boundary;
    let malformedStep = false;
    let cumulativeUsage = null;
    let resultSeen = false;
    let success = false;

    return {
        observe(event) {
            if (event?.event === 'result' && event.result) {
                resultSeen = true;
                success = event.result.status === 'SUCCESS';
                cumulativeUsage = snapshot(event.result.usage);
                return;
            }
            if (event?.event !== 'step_update' || !event.step_update) return;
            const step = event.step_update;
            const index = step.step_index;
            if (!count(index)) {
                if (step.usage) malformedStep = true;
                return;
            }
            lastStepIndex = Math.max(lastStepIndex, index);
            if (index <= boundary || step.state !== 'DONE') return;
            const measured = snapshot(step.usage);
            if (measured) {
                // Repeated DONE events update one entry; they never add a
                // second copy of the same model call or checkpoint.
                steps.set(index, measured);
                missingSteps.delete(index);
            } else if (step.usage || step.step_type === 'agent_response' || step.step_type === 'checkpoint') {
                missingSteps.add(index);
            }
        },

        finish({ complete = true } = {}) {
            const base = { cumulativeUsage, lastStepIndex, usage: null, turnUsage: null, source: 'unavailable', warning: null };
            if (!complete || !resultSeen || !success) return { ...base, warning: 'incomplete-result' };

            const canDelta = !resuming || baseline !== null;
            const delta = canDelta ? usageDelta(cumulativeUsage, baseline) : null;
            const measured = sumSnapshots([...steps.values()]);
            const completeSteps = measured && !malformedStep && !missingSteps.size && (!resuming || boundary >= 0);
            const mappedDelta = mapAgyTurnUsage(delta, { inputMode });
            const mappedSteps = completeSteps ? mapAgyTurnUsage(measured, { inputMode }) : null;

            if (mappedSteps && (!mappedDelta || agrees(measured, delta))) {
                return {
                    ...base, usage: mappedSteps, turnUsage: measured, source: 'steps',
                    warning: cumulativeUsage && canDelta && !delta ? 'cumulative-counters-regressed' : null,
                };
            }
            if (mappedDelta) {
                return {
                    ...base, usage: mappedDelta, turnUsage: delta, source: resuming ? 'cumulative-delta' : 'cumulative',
                    warning: completeSteps && !agrees(measured, delta) ? 'step-usage-disagrees' : null,
                };
            }
            const warning = !cumulativeUsage ? 'usage-not-reported'
                : !canDelta ? 'usage-baseline-missing'
                    : !delta ? 'cumulative-counters-regressed'
                        : 'usage-accounting-unknown';
            return { ...base, warning };
        },
    };
}


/**
 * Observe actual context size separately from cumulative/request aggregate
 * usage. A checkpoint is an integrity boundary even when it has no usage.
 * Do not count replayed steps or infer active context from terminal counters.
 * The observer keeps only bounded scalar metadata, no response text.
 */
export function createAgyContextObserver({ previousStepIndex = -1, inputMode = 'uncached' } = {}) {
    if (!['uncached', 'inclusive'].includes(inputMode)) throw new TypeError('Unknown AGY input token accounting mode');
    const boundary = count(previousStepIndex) ? previousStepIndex : -1;
    const checkpoints = new Set();
    let unknownCheckpointIndex = false;
    let latestCheckpoint = null;
    let latestGeneration = null;
    const measured = (step, index) => {
        const mapped = mapAgyTurnUsage(step.usage, { inputMode });
        const cached = mapped?.prompt_tokens_details?.cached_tokens ?? null;
        return {
            stepIndex: index,
            promptTokens: mapped?.prompt_tokens ?? null,
            cachedTokens: cached,
            uncachedTokens: mapped && cached !== null ? mapped.prompt_tokens - cached : null,
            durationSeconds: Number.isFinite(step.duration_seconds) && step.duration_seconds >= 0 ? step.duration_seconds : null,
        };
    };
    return {
        observe(event) {
            if (event?.event !== 'step_update' || !event.step_update) return;
            const step = event.step_update;
            const type = step.step_type;
            if (type !== 'checkpoint' && type !== 'agent_response') return;
            const index = step.step_index;
            if (!count(index)) {
                if (type === 'checkpoint') unknownCheckpointIndex = true;
                return;
            }
            if (index <= boundary) return;
            if (type === 'checkpoint') {
                checkpoints.add(index);
                if (step.state === 'DONE' && (!latestCheckpoint || index >= latestCheckpoint.stepIndex))
                    latestCheckpoint = measured(step, index);
            } else if (step.state === 'DONE' && (!latestGeneration || index >= latestGeneration.stepIndex)) {
                latestGeneration = measured(step, index);
            }
        },
        finish() {
            return {
                checkpointObserved: checkpoints.size > 0 || unknownCheckpointIndex,
                checkpointCount: checkpoints.size,
                unknownCheckpointIndex,
                latestCheckpoint: latestCheckpoint ? { ...latestCheckpoint } : null,
                latestGeneration: latestGeneration ? { ...latestGeneration } : null,
            };
        },
    };
}
