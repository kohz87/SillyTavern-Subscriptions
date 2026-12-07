// Provider-independent, hash-only canonical context manifest.
// Component IDs must come from the caller, never from guessed system roles.
import { contextHash, stableJson, validateMessages, MAX_CONTEXT_MESSAGES } from './context-sync.js';
import { planCanonicalContext } from './reconciliation-plan.js';

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9._:/-]{1,160}$/;
const KINDS = new Set(['static', 'dynamic', 'history', 'task', 'unclassified']);
const bytes = value => Buffer.byteLength(stableJson(value), 'utf8');
const fail = message => { throw new Error(message); };
const safeCount = n => Number.isSafeInteger(n) && n >= 0;

function body(entries) { return { version: 1, entries }; }

export function validateManifest(manifest) {
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.entries)
        || manifest.entries.length < 1 || manifest.entries.length > MAX_CONTEXT_MESSAGES
        || !HASH.test(manifest.digest ?? '')) fail('Invalid canonical manifest.');
    const seen = new Set();
    for (const [position, e] of manifest.entries.entries()) {
        if (!e || typeof e.id !== 'string' || e.id.length > 256
            || !(e.id.startsWith('explicit:') || e.id.startsWith('anonymous:'))
            || !KINDS.has(e.kind) || typeof e.hash !== 'string' || !HASH.test(e.hash)
            || !safeCount(e.revision) || e.revision < 1 || e.position !== position
            || !safeCount(e.bytes) || seen.has(e.id)) fail('Invalid canonical manifest entry.');
        if (e.id.startsWith('explicit:') && !ID.test(e.id.slice(9))) fail('Invalid explicit component identity.');
        if (e.id.startsWith('anonymous:') && (e.kind !== 'unclassified'
            || !new RegExp('^anonymous:' + e.hash + ':[1-9][0-9]*$').test(e.id))) fail('Invalid anonymous component identity.');
        seen.add(e.id);
    }
    if (contextHash(body(manifest.entries)) !== manifest.digest) fail('Canonical manifest checksum mismatch.');
    return manifest;
}

/**
 * descriptors, when supplied, must align exactly with the messages array.
 * A trusted upstream integration supplies {id,kind}; null means unclassified.
 * Anonymous entries have occurrence IDs, not semantic identity across edits.
 * No prompt text is retained. Revision numbers track consecutive appearances; an ID reinserted after removal starts at 1.
 */
export function buildCanonicalManifest(messages, { descriptors = null, previous = null } = {}) {
    validateMessages(messages);
    if (descriptors !== null && (!Array.isArray(descriptors) || descriptors.length !== messages.length))
        fail('Component descriptors must align with canonical messages.');
    const prior = new Map(previous === null ? [] : validateManifest(previous).entries.map(e => [e.id, e]));
    const occurrences = new Map();
    const used = new Set();
    const entries = messages.map((message, position) => {
        const hash = contextHash(message);
        const d = descriptors?.[position] ?? null;
        let id, kind;
        if (d === null) {
            const ordinal = (occurrences.get(hash) ?? 0) + 1;
            occurrences.set(hash, ordinal);
            id = 'anonymous:' + hash + ':' + ordinal;
            kind = 'unclassified';
        } else {
            if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !ID.test(d.id)
                || !KINDS.has(d.kind)) fail('Invalid component descriptor.');
            id = 'explicit:' + d.id;
            kind = d.kind;
        }
        if (used.has(id)) fail('Duplicate component identity.');
        used.add(id);
        const old = prior.get(id);
        const changed = old && (old.hash !== hash || old.kind !== kind);
        const revision = old ? old.revision + Number(Boolean(changed)) : 1;
        if (!Number.isSafeInteger(revision)) fail('Component revision overflow.');
        return { id, kind, hash, revision, position, bytes: bytes(message) };
    });
    return validateManifest({ ...body(entries), digest: contextHash(body(entries)) });
}

/** Local reconciliation only: index changes are explicit, even for unchanged content. */
export function diffCanonicalManifests(previous, current) {
    validateManifest(previous);
    validateManifest(current);
    const old = new Map(previous.entries.map(e => [e.id, e]));
    const next = new Map(current.entries.map(e => [e.id, e]));
    const removed = previous.entries.filter(e => !next.has(e.id)).map(e => e.id);
    const inserted = [], replaced = [], retained = [], moved = [];
    for (const e of current.entries) {
        const before = old.get(e.id);
        if (!before) inserted.push(e.id);
        else {
            (before.hash === e.hash && before.kind === e.kind ? retained : replaced).push(e.id);
            if (before.position !== e.position) moved.push(e.id);
        }
    }
    return { removed, inserted, replaced, retained, moved, order: current.entries.map(e => e.id) };
}

function checkMessages(manifest, messages) {
    validateManifest(manifest);
    validateMessages(messages);
    if (manifest.entries.length !== messages.length
        || manifest.entries.some((e, i) => contextHash(messages[i]) !== e.hash
            || bytes(messages[i]) !== e.bytes)) fail('Messages do not match canonical manifest.');
}

/** A patch is sensitive local data. Do not log it or send it to an append-only provider. */
export function createCanonicalPatch(previous, current, currentMessages) {
    checkMessages(current, currentMessages);
    const changes = diffCanonicalManifests(previous, current);
    const needed = new Set([...changes.inserted, ...changes.replaced]);
    return {
        version: 1, baseDigest: previous.digest, target: current,
        values: current.entries.filter(e => needed.has(e.id))
            .map(e => ({ id: e.id, message: JSON.parse(stableJson(currentMessages[e.position])) })),
    };
}

/** Exact reconstruction from verified base + changes, with target ordering. */
export function applyCanonicalPatch(previous, previousMessages, patch) {
    checkMessages(previous, previousMessages);
    if (!patch || patch.version !== 1 || patch.baseDigest !== previous.digest
        || !Array.isArray(patch.values)) fail('Patch base does not match.');
    const target = validateManifest(patch.target);
    const changes = diffCanonicalManifests(previous, target);
    const expected = new Set([...changes.inserted, ...changes.replaced]);
    const values = new Map(previous.entries.map(e => [e.id, previousMessages[e.position]]));
    for (const item of patch.values) {
        if (!item || !expected.delete(item.id)) fail('Unexpected or duplicate patch value.');
        values.set(item.id, item.message);
    }
    if (expected.size) fail('Missing patch value.');
    const reconstructed = target.entries.map(e => values.get(e.id));
    checkMessages(target, reconstructed);
    return JSON.parse(stableJson(reconstructed));
}

/** Aggregate only; no prompt, hashes, component IDs or credentials. */
export function describeManifestChanges(previous, current) {
    const changes = diffCanonicalManifests(previous, current);
    const retained = new Set(changes.retained);
    return {
        retained: changes.retained.length, inserted: changes.inserted.length,
        replaced: changes.replaced.length, removed: changes.removed.length,
        moved: changes.moved.length, currentBytes: current.entries.reduce((n, e) => n + e.bytes, 0),
        retainedBytes: current.entries.reduce((n, e) => n + (retained.has(e.id) ? e.bytes : 0), 0),
    };
}

/**
 * Cache availability is deliberately NOT an input to transport selection.
 * Only a verified exact append is permitted for an append-only transport.
 * Full canonical inference requests use the complete original message array.
 * No remote mutation capability is asserted by the local patch functions.
 */
export function planContextTransport(messages, { transport = 'canonical', ...state } = {}) {
    validateMessages(messages);
    if (transport === 'canonical') return {
        action: 'full', reason: 'canonical_transport', messagesToSend: messages,
    };
    if (transport === 'append-only') return planCanonicalContext(messages, {
        ...state,
        // Local hashes alone cannot attest that a provider still holds the
        // exact conversation. Unknown native state must fail closed.
        nativeReady: state.nativeReady === true,
        runtimeMatches: state.runtimeMatches === true,
        checkpointObserved: state.checkpointObserved !== false,
    });
    fail('Unsupported context transport capability.');
}
