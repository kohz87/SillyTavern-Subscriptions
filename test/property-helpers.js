// Reproducible generative tests. Override one test with PBT_SEED/PBT_PATH to
// replay fast-check's minimized failure; PBT_RUNS scales the whole suite.
import fc from 'fast-check';

function integer(name, fallback, min, max) {
    if (process.env[name] === undefined) return fallback;
    const value = Number(process.env[name]);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer from ${min} to ${max}.`);
    }
    return value;
}

export function check(property, options = {}) {
    return fc.assert(property, {
        ...options,
        seed: integer('PBT_SEED', options.seed ?? 20261203, -2147483648, 2147483647),
        numRuns: integer('PBT_RUNS', options.numRuns ?? 400, 1, 1000000),
        ...(process.env.PBT_PATH !== undefined ? { path: process.env.PBT_PATH } : {}),
    });
}

export { fc };
