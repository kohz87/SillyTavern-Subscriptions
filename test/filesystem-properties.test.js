import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fc, check } from './property-helpers.js';
import { readCodexConfig, codexHomeCandidates, resolveCodexHome } from '../lib/codex/config.js';
import { sweepStaleResumeDirs, __resetResumeSweep } from '../lib/claude/session-store.js';

const wordArb = fc.array(fc.constantFrom('a', 'b', 'c', 'x', '1', '2'), { minLength: 1, maxLength: 15 }).map((xs) => xs.join(''));

test('property: Codex TOML scan recognizes equivalent table, dotted and inline provider/MCP declarations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'subscriptions-config-property-'));
    try {
        check(fc.property(wordArb, fc.constantFrom('table', 'dotted', 'inline'), fc.constantFrom('bare', 'double', 'single'), (name, form, quote) => {
            const key = `server${name}`;
            const spelled = quote === 'double' ? `"${key}"` : quote === 'single' ? `'${key}'` : key;
            const provider = form === 'table' ? `[model_providers.${spelled}]\nbase_url = "https://${name}.invalid/v1"` : form === 'dotted' ? `model_providers.${spelled}.base_url = "https://${name}.invalid/v1"` : `model_providers.${spelled} = { base_url = "https://${name}.invalid/v1" }`;
            const mcp = form === 'table' ? `[mcp_servers.${spelled}]\ncommand = "fixture"` : form === 'dotted' ? `mcp_servers.${spelled}.command = "fixture"` : `mcp_servers.${spelled} = { command = "fixture" }`;
            writeFileSync(join(dir, 'config.toml'), `model_provider = "${key}"\nmodel = "gpt-fixture"\n${provider}\n${mcp}\n`);
            const parsed = readCodexConfig(dir);
            assert.equal(parsed.modelProvider, key);
            assert.equal(parsed.model, 'gpt-fixture');
            assert.equal(parsed.providers[key].base_url, `https://${name}.invalid/v1`);
            assert.deepEqual(parsed.mcpNames, [key]);
        }), { numRuns: 100 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('property: Codex explicit home precedence is stable and the stock home precedes wrapper guesses', () => {
    const saved = { plugin: process.env.ST_SUBSCRIPTIONS_CODEX_HOME, codex: process.env.CODEX_HOME };
    try {
        check(fc.property(wordArb, fc.boolean(), fc.boolean(), (suffix, plugin, codex) => {
            delete process.env.ST_SUBSCRIPTIONS_CODEX_HOME; delete process.env.CODEX_HOME;
            const pluginPath = join(tmpdir(), `plugin-home-${suffix}`);
            const codexPath = join(tmpdir(), `codex-home-${suffix}`);
            if (plugin) process.env.ST_SUBSCRIPTIONS_CODEX_HOME = pluginPath;
            if (codex) process.env.CODEX_HOME = codexPath;
            const candidates = codexHomeCandidates();
            assert.equal(new Set(candidates).size, candidates.length);
            assert.ok(candidates.indexOf(join(homedir(), '.codex')) < candidates.indexOf(join(homedir(), '.codex-cli')));
            if (plugin) assert.equal(resolveCodexHome(), pluginPath);
            else if (codex) assert.equal(resolveCodexHome(), codexPath);
            else assert.equal(candidates[0], join(homedir(), '.codex'));
        }));
    } finally {
        if (saved.plugin === undefined) delete process.env.ST_SUBSCRIPTIONS_CODEX_HOME; else process.env.ST_SUBSCRIPTIONS_CODEX_HOME = saved.plugin;
        if (saved.codex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved.codex;
    }
});

test('property: stale-resume cleanup deletes only old single-project directories matching its ownership marker', () => {
    const base = mkdtempSync(join(tmpdir(), 'subscriptions-sweep-property-'));
    const savedEnv = new Map(['TMPDIR', 'TMP', 'TEMP'].map((key) => [key, process.env[key]]));
    const realSetTimeout = globalThis.setTimeout;
    let scheduled;
    try {
        // The production callback still performs real filesystem operations;
        // only its five-second delay is driven deterministically by the test.
        for (const key of savedEnv.keys()) process.env[key] = base;
        globalThis.setTimeout = (fn, ms) => { scheduled = { fn, ms }; return { unref() {} }; };
        check(fc.property(wordArb, fc.constantFrom('owned', 'foreign', 'multiple', 'recent', 'other-prefix'), (suffix, kind) => {
            const cwd = `/fixture/owned-${suffix}`;
            const marker = cwd.replace(/[^a-zA-Z0-9]/g, '-');
            const dir = join(base, `${kind === 'other-prefix' ? 'foreign' : 'claude-resume'}-${suffix}`);
            mkdirSync(join(dir, 'projects', kind === 'foreign' ? 'foreign-project' : marker), { recursive: true });
            if (kind === 'multiple') mkdirSync(join(dir, 'projects', 'second-project'));
            const when = new Date(Date.now() + (kind === 'recent' ? 3600000 : -3600000));
            utimesSync(dir, when, when);
            __resetResumeSweep(); scheduled = null;
            sweepStaleResumeDirs(cwd, { olderThanMs: 60000 });
            assert.equal(scheduled.ms, 5000);
            scheduled.fn();
            assert.equal(existsSync(dir), kind !== 'owned');
            rmSync(dir, { recursive: true, force: true });
        }), { numRuns: 100 });
    } finally {
        globalThis.setTimeout = realSetTimeout;
        for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        __resetResumeSweep();
        rmSync(base, { recursive: true, force: true });
    }
});

test('property: SDK update warnings track numeric installed/required versions, not lexical ordering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'subscriptions-sdk-property-'));
    const root = dirname(dirname(fileURLToPath(import.meta.url)));
    try {
        // Run the actual loader in an isolated package tree so generated
        // metadata cannot modify installed dependencies or another test.
        for (const relative of ['lib/claude/sdk-loader.js', 'lib/common/exec.js', 'lib/common/platform.js']) {
            const target = join(dir, relative); mkdirSync(dirname(target), { recursive: true }); copyFileSync(join(root, relative), target);
        }
        const sdkDir = join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
        mkdirSync(sdkDir, { recursive: true }); writeFileSync(join(sdkDir, 'index.js'), 'export {};');
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
        const { sdkUpdateNeeded } = await import(pathToFileURL(join(dir, 'lib/claude/sdk-loader.js')).href);
        const versionArb = fc.tuple(fc.integer({ min: 0, max: 20 }), fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 1000 }));
        check(fc.property(versionArb, versionArb, (installed, required) => {
            const iv = installed.join('.'); const rv = required.join('.');
            writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies: { '@anthropic-ai/claude-agent-sdk': `^${rv}` } }));
            writeFileSync(join(sdkDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', type: 'module', exports: './index.js', version: iv }));
            const rank = (v) => v[0] * 201 * 1001 + v[1] * 1001 + v[2];
            assert.deepEqual(sdkUpdateNeeded(), rank(installed) < rank(required) ? { installed: iv, required: rv } : null);
        }), { numRuns: 100, examples: [[[0, 3, 9], [0, 3, 285]], [[1, 0, 0], [0, 99, 999]]] });
        // Confirm the fixture never changed the repository's package metadata.
        assert.ok(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies['@anthropic-ai/claude-agent-sdk']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
});
