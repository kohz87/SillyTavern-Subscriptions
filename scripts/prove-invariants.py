#!/usr/bin/env python3
"""Finite implementation checks and explicit abstract proofs; no model calls.

Install the optional, development-only solver from proofs/requirements.txt.
Run with --json for a machine-readable report. An unknown solver result fails.
These checks do not prove all JavaScript, external SDKs, filesystem durability,
cryptographic collision resistance, cache hits, or an arbitrary future change.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

try:
    import z3
except ImportError:
    sys.exit("Install proof dependencies: python3 -m pip install -r proofs/requirements.txt")

ROOT = Path(__file__).resolve().parent.parent
REPORT = []


def prove(name, assumptions, claim, scope):
    solver = z3.Solver()
    solver.set(timeout=15000)
    solver.add(*assumptions, z3.Not(claim))
    answer = solver.check()
    if answer != z3.unsat:
        detail = str(solver.model()) if answer == z3.sat else solver.reason_unknown()
        raise AssertionError(f"{name}: expected unsat; got {answer}: {detail}")
    REPORT.append({"id": name, "result": "unsat", "scope": scope})


def counterexample(name, assertions, scope):
    solver = z3.Solver()
    solver.set(timeout=15000)
    solver.add(*assertions)
    if solver.check() != z3.sat:
        raise AssertionError(f"{name}: expected a satisfiable counterexample")
    REPORT.append({"id": name, "result": "sat", "scope": scope, "counterexample": str(solver.model())})


def actual_policy():
    table = json.loads(subprocess.check_output([os.environ.get("NODE", "node"), "scripts/proof-domain.mjs"], cwd=ROOT, text=True))
    assert len(table['actions']) == 96 and len(table['completions']) == 128
    action_fields = table['actionFields']
    assert len({tuple(row[f] for f in ['mode', *action_fields]) for row in table['actions']}) == 96
    completion_fields = table['completionFields']
    assert len({tuple(row[f] for f in completion_fields) for row in table['completions']}) == 128
    args = {name: z3.Bool(name) for name in action_fields}
    mode, result = z3.Int('mode'), z3.Int('action_result')
    modes = {'adaptive': 0, 'persistent': 1, 'shared': 2}
    persistent = mode == modes['persistent']
    codes = {'new': 0, 'resume': 1, 'reject': 2}
    relation = z3.Or(*[z3.And(mode == modes[row['mode']], result == codes[row['result']],
                              *[args[f] == row[f] for f in action_fields]) for row in table['actions']])
    safe = z3.And(args['present'], args['ready'], z3.Not(args['expired']), args['runtimeMatches'], args['contextMatches'])
    scope = "actual sessionAction implementation; all 96 mode/Boolean inputs; contextMatches means exact history or Shared snapshot eligibility, established by callers"
    prove('POL-01-resume-gates', [relation], (result == 1) == safe, scope)
    prove('POL-02-persistent-fails-closed', [relation], (result == 2) == z3.And(persistent, args['present'], z3.Not(safe)), scope)
    prove('POL-03-rebuild-only-when-permitted', [relation], (result == 0) == z3.And(z3.Not(safe), z3.Or(z3.Not(persistent), z3.Not(args['present']))), scope)
    flags = {name: z3.Bool(name) for name in completion_fields}
    retain = z3.Bool('retain')
    completion_relation = z3.Or(*[z3.And(retain == (row['result'] is None),
        *[flags[f] == row[f] for f in completion_fields]) for row in table['completions']])
    accepted = z3.And(z3.Not(flags['stopped']), flags['finalResponseMatches'], flags['complete'],
        flags['hasConversationId'], z3.Not(flags['prefill']), flags['hasResponse'], flags['responseMatches'])
    prove('POL-04-checkpoint-requires-every-completion-gate', [completion_relation], retain == accepted,
          "actual completionDiscardReason implementation; all 128 Boolean inputs")
    return {'session_action_inputs': 96, 'completion_inputs': 128}


def accounting():
    uncached, cached, output, thinking = z3.Ints('uncached cached output thinking')
    prompt, total = uncached + cached, uncached + cached + output
    bounded = [uncached >= 0, cached >= 0, output >= 0, thinking >= 0, thinking <= output, total <= 2 ** 53 - 1]
    scope = "integer abstraction of usage.js; validated nonnegative safe integers, known cache, thinking <= output"
    prove('USE-01-token-conservation', bounded, z3.And(prompt >= cached, total == prompt + output, total - thinking >= prompt), scope)
    before, delta = z3.Ints('before delta')
    prove('USE-02-cumulative-delta-inverse', [before >= 0, delta >= 0, before + delta <= 2 ** 53 - 1],
          (before + delta) - before == delta, "integer abstraction per cumulative counter; counters do not reset")
    a, b, c = z3.Ints('a b c')
    prove('USE-03-telescoping-induction-step', [a >= 0, b >= a, c >= b, c <= 2 ** 53 - 1],
          (b - a) + (c - b) == c - a, "integer abstraction; the identity composes by induction for any finite monotone trace")
    index, value = z3.Ints('step_index step_value')
    entries = z3.Array('steps', z3.IntSort(), z3.IntSort())
    prove('USE-04-step-replay-idempotent', [], z3.Store(z3.Store(entries, index, value), index, value) == z3.Store(entries, index, value),
          "map abstraction of completed-step storage; includes all integer indices and values, no sum overflow claim")


def lifecycle():
    # Abstract state: absent=0, inflight=1, ready=2, invalid=3.
    state, event = z3.Ints('state event')
    good, validated = z3.Bools('good_checkpoint validated_completion')
    # Events: begin=0, success=1, fail/abort/crash=2, reset=3, no-op=4.
    permitted = z3.And(event >= 0, event <= 4, z3.Implies(event == 1, z3.And(state == 1, validated)))
    nxt = z3.If(event == 0, 1, z3.If(event == 1, 2, z3.If(event == 2, 3, z3.If(event == 3, 0, state))))
    next_good = z3.If(event == 1, validated, z3.If(event == 4, good, False))
    invariant = z3.Implies(state == 2, good)
    scope = "abstract session lifecycle; begin persists inflight before provider call, success guard is obeyed, one owner process"
    prove('LIFE-01-initial-state-safe', [state == 0], invariant, scope)
    prove('LIFE-02-checkpoint-safety-induction', [state >= 0, state <= 3, invariant, permitted], z3.Implies(nxt == 2, next_good), scope)
    prove('LIFE-03-failure-reset-never-ready', [state >= 0, state <= 3, z3.Or(event == 2, event == 3)], nxt != 2, scope)
    count, maximum = z3.Ints('registry_count registry_maximum')
    present = z3.Bool('identity_already_present')
    # Admission prunes to max-1 before adding; replacement changes no count.
    after_prune = z3.If(count < maximum, count, maximum - 1)
    after = z3.If(present, count, after_prune + 1)
    prove('LIFE-04-bounded-registry-admission', [maximum >= 1, count >= 0, count <= maximum], z3.And(after >= 0, after <= maximum),
          "capacity abstraction; fixed maximum, initial count within limit, no external writers, admission refuses if every slot is busy")


def folding_and_context():
    # prefix sums capture the bytes in retained sections; separators are two ASCII bytes.
    count, bytes_sum, extra = z3.Ints('section_count section_bytes next_section_bytes')
    old = bytes_sum + 2 * z3.If(count > 0, count - 1, 0)
    new = bytes_sum + extra + 2 * count
    prove('FOLD-01-byte-count-induction', [count >= 0, bytes_sum >= 0, extra >= 0],
          new == old + extra + z3.If(count > 0, 2, 0),
          "integer byte-count abstraction; section bytes include escaped headings, real agent template, and UTF-8 encoding")
    old_text, suffix, obsolete = z3.Strings('old_history appended_instruction obsolete_state')
    prove('CTX-01-append-cannot-remove-prior-state', [z3.Contains(old_text, obsolete)],
          z3.Contains(z3.Concat(old_text, suffix), obsolete), "unbounded string model; append-only native history")
    rebuilt = z3.String('rebuilt_prompt')
    counterexample('CTX-02-equal-reply-does-not-imply-equal-history', [old_text == 'World state: open.\nUser: enter.',
        suffix == '\nAssistant: OK\nUser: continue.', rebuilt == 'World state: closed.\nUser: enter.' + '\nAssistant: OK\nUser: continue.',
        z3.Concat(old_text, suffix) != rebuilt], "synthetic counterexample to resuming rewritten world state merely because the accepted reply matches")


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--json', action='store_true')
    options = parser.parse_args()
    domain = actual_policy()
    accounting()
    lifecycle()
    folding_and_context()
    source_files = ['lib/gemini/session-policy.js', 'lib/gemini/session-manager.js', 'lib/gemini/context-sync.js', 'lib/gemini/shared-context.js', 'lib/gemini/agy.js',
                    'lib/gemini/usage.js', 'lib/gemini/fold.js', 'scripts/proof-domain.mjs', 'scripts/prove-invariants.py']
    report = {'solver': 'Z3 ' + z3.get_version_string(),
        'node': subprocess.check_output([os.environ.get('NODE', 'node'), '--version'], text=True).strip(),
        'source_sha256': {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in source_files},
        'finite_implementation_domains': domain,
        'proved_obligations': sum(r['result'] == 'unsat' for r in REPORT),
        'counterexamples': sum(r['result'] == 'sat' for r in REPORT), 'checks': REPORT}
    if options.json:
        print(json.dumps(report, indent=2))
    else:
        for row in REPORT:
            print(f"{row['result']:5s} {row['id']} — {row['scope']}")
        print(f"{report['proved_obligations']} obligations proved; {report['counterexamples']} counterexample; Z3 {z3.get_version_string()}")
