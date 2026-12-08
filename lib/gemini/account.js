// Observed subscription activity and the documented read-only AGY quota command.
// No account identifiers, prompts, credentials, raw CLI output or provider
// endpoints are stored or returned. A historical success is not a login probe.
import { execFile } from 'node:child_process';
import { agyLaunchSpec, agyVersion, agyBilling, buildAgyEnv, chatWorkspace, compareVersions } from './agy.js';

export const MIN_QUOTA_VERSION = '1.5.22';
export const QUOTA_REFRESH_MS = 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_GROUPS = 32;
const MAX_BUCKETS = 32;
const label = v => typeof v === 'string' && v.trim() && v.length <= 160 ? v.trim() : null;

let lastSuccessfulAt = null;
export function observeSubscriptionSuccess({ backend, allowApiKey, result, signal, now = Date.now() }) {
    if (backend === 'subscription' && allowApiKey === false && !signal?.aborted
        && result?.complete === true && result.status === 'SUCCESS'
        && typeof result.response === 'string' && result.response.trim()
        && Number.isSafeInteger(now) && now > 0) {
        lastSuccessfulAt = Math.max(lastSuccessfulAt ?? 0, now);
    }
}
export function geminiSubscriptionActivity() {
    return { lastSuccessfulAt };
}

function resetTimestamp(v) {
    if (typeof v !== 'string' || v.length > 64 || !/^\d{4}-\d{2}-\d{2}T/.test(v)) return null;
    const at = Date.parse(v);
    // AGY 1.5.25 reports Unix epoch for a fully available five-hour bucket.
    // Treat it as an absent reset time, not a historical quota deadline.
    return Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : null;
}

/** Only known provider quota fields, not token consumption. Unknown/missing
 * fractions remain null. Preserve provider group names, including new groups. */
export function parseAgyQuota(stdout) {
    if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('Invalid quota response.');
    const doc = JSON.parse(stdout);
    if (doc?.status !== 'SUCCESS' || (doc.num_turns !== undefined && doc.num_turns !== 0)
        || (doc.usage?.total_tokens !== undefined && doc.usage.total_tokens !== 0)
        || !Array.isArray(doc.command?.data?.groups) || doc.command.data.groups.length > MAX_GROUPS) {
        throw new Error('Unsupported quota response.');
    }
    return doc.command.data.groups.map(group => {
        const name = label(group?.name);
        if (!name || !Array.isArray(group.buckets) || group.buckets.length > MAX_BUCKETS) throw new Error('Invalid quota group.');
        const buckets = group.buckets.map(bucket => {
            const name = label(bucket?.name) ?? label(bucket?.window) ?? label(bucket?.id);
            if (!name) throw new Error('Invalid quota bucket.');
            const fraction = bucket.remaining_fraction;
            return {
                name,
                window: label(bucket.window),
                remainingFraction: typeof fraction === 'number' && Number.isFinite(fraction)
                    && fraction >= 0 && fraction <= 1 ? fraction : null,
                resetAt: resetTimestamp(bucket.reset_time),
            };
        });
        return { name, buckets };
    });
}

function runUsageCommand(launch, args, options) {
    return new Promise((resolve, reject) => {
        const proc = execFile(launch.command, [...launch.args, ...args], options, (error, stdout) => {
            if (error) reject(error); else resolve(stdout);
        });
        proc.stdin?.on('error', () => {});
        proc.stdin?.end();
    });
}

/** A single bounded in-process quota reader. No timer/polling and no prompt
 * mode fallback. Cache successes AND failures to limit refresh storms. */
export function createGeminiQuotaReader({
    resolveLaunch = agyLaunchSpec, readBilling = agyBilling, readVersion = agyVersion,
    run = runUsageCommand, env = buildAgyEnv, cwd = chatWorkspace, now = Date.now,
} = {}) {
    let last = null;
    let pending = null;
    const runtime = () => {
        const launch = resolveLaunch();
        if (!launch || readBilling().subscriptionBlocked) return null;
        return { launch, key: JSON.stringify([launch.path, launch.command, launch.args]) };
    };
    const unavailable = message => ({ ok: false, message, fetchedAt: now() });
    const snapshot = () => {
        const current = runtime();
        return {
            available: !!current,
            quota: current && last?.key === current.key ? last.result : null,
        };
    };
    async function refresh() {
        const current = runtime();
        if (!current) {
            last = null;
            return unavailable('Quota is available only for a configured Google sign-in CLI, not an API key or relay.');
        }
        if (pending) return pending.key === current.key ? pending.promise : unavailable('A quota check is already running for another CLI configuration.');
        if (last?.key === current.key && now() - last.result.fetchedAt < QUOTA_REFRESH_MS) return last.result;
        const promise = (async () => {
            let result;
            try {
                const version = await readVersion(current.launch);
                const supported = compareVersions(version, MIN_QUOTA_VERSION);
                if (supported === null || supported < 0) {
                    result = unavailable('Quota requires Antigravity CLI 1.5.22 or newer. No prompt fallback is attempted.');
                } else if (runtime()?.key !== current.key) {
                    result = unavailable('CLI configuration changed before the quota check.');
                } else {
                    // Official subcommand, never -p, never shell, no prompt or
                    // API-key variables. Run as the same OS user as the proxy.
                    const stdout = await run(current.launch, ['usage', '--json'], {
                        timeout: 12000, maxBuffer: MAX_OUTPUT_BYTES, killSignal: 'SIGKILL',
                        windowsHide: true, shell: false, encoding: 'utf8',
                        cwd: cwd(), env: env({ allowApiKey: false }),
                    });
                    result = { ok: true, groups: parseAgyQuota(stdout), fetchedAt: now() };
                }
            } catch {
                // Do not expose stderr/stdout: CLI failures may contain
                // personal account information or authentication URLs.
                result = unavailable('Quota unavailable: check agy usage --json on the server and verify the Google sign-in.');
            }
            if (runtime()?.key !== current.key) {
                last = null;
                return unavailable('CLI configuration changed during the quota check.');
            }
            last = { key: current.key, result };
            return result;
        })();
        pending = { key: current.key, promise };
        try { return await promise; }
        finally { if (pending?.promise === promise) pending = null; }
    }
    return { snapshot, refresh };
}

const reader = createGeminiQuotaReader();
export function geminiAccountSnapshot() {
    const current = reader.snapshot();
    return { ...current, activity: current.available ? geminiSubscriptionActivity() : { lastSuccessfulAt: null } };
}
export async function handleGeminiAccount(_req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.json(geminiAccountSnapshot());
}
export async function handleGeminiQuota(_req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const quota = await reader.refresh();
    const current = geminiAccountSnapshot();
    res.json({ ...current, quota: current.available ? quota : null });
}
