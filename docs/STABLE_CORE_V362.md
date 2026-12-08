# v3.6.2 phase 1: Stable Core, Mutable Context (offline projection)

## Verified source boundary

SillyTavern 1.18.0:
- [openai.js, preparePromptsForChatCompletion](https://github.com/SillyTavern/SillyTavern/blob/1.18.0/public/scripts/openai.js#L1358-L1495) assembles worldInfoBefore/After, descriptions, persona and extension prompts with preset ordering, overrides and filters.
- [prepareOpenAIMessages](https://github.com/SillyTavern/SillyTavern/blob/1.18.0/public/scripts/openai.js#L1533-L1622) populates the token-budgeted request, may squash consecutive system messages, then emits CHAT_COMPLETION_PROMPT_READY with only chat/dryRun.
- [squashSystemMessages](https://github.com/SillyTavern/SillyTavern/blob/1.18.0/public/scripts/openai.js#L3822-L3860) joins system messages with LF, losing the individual source boundary in the outgoing request. CHAT_COMPLETION_SETTINGS_READY receives the assembled request, not a complete source ledger. The context's extensionPrompts and chatCompletionSettings are source candidates, not proof of final placement.
- [Story Suite static.js](https://github.com/kohz87/story_suite/blob/824d555f70c3e72b1bb2a11cc4fd8f90573ee19d/core/prompt-parts/static.js) passes per-turn hints to registry.contexts(hint) and context.static(hint). [prompt-hooks.js](https://github.com/kohz87/story_suite/blob/824d555f70c3e72b1bb2a11cc4fd8f90573ee19d/core/turn/prompt-hooks.js) may restore missing instructions and append a cue. Static-labelled slots can therefore vary. Do not freeze the entire slot merely because it is called static.

## Implemented boundary

Reuse the exact unique instruction matcher, component compiler and production byte calculation. A caller explicitly nominates source text. A proposed immutable core is only the contiguous verified leading prefix of those static declarations (anonymous whitespace can join it). It ends at the first dynamic or opaque nonblank segment. A split inside a squashed message is proposed only at the first LF boundary after the last complete selected static component (or its own terminal LF). Leading whitespace of an opaque gap may contain that boundary; no nonblank opaque text or part of a declared component is moved. Later indentation and blank lines remain mutable. Later static text stays in the mutable remainder, without reordering. Local reconstruction must reproduce the original canonical request exactly. Metadata, ambiguous matches and unsupported text do not authorize promotion. The audit does not change production agent content, native session identity, prompts, settings or billing.

The candidate uses a different system/user representation, not exact native context replacement. The entire mutable remainder is still submitted; older native copies are not removed. Even a perfect source map cannot guarantee narrative equivalence. It may cost more stdin than current Partitioned Snapshot. Measure both using the same 180000/720000 guards, including full canonical JSON and bootstrap estimates. No cache or quota savings are inferred.

## Offline use

Use a saved JSON request or the existing local HAR. A SillyTavern preset export with a prompts array can be used to propose exact source candidates by explicitly selecting its system-prompt identifiers:

```bash
node scripts/audit-context-budget.mjs --stable-preset /path/to/preset.json --static-ids main 10.1.1.158.har
```

Select additional IDs only when you intend to consider those exact rules as candidates. Raw macros or overrides may prevent a match. All other nonempty exported prompt texts are included as unclassified competing candidates. If no authoritative static prefix can be matched, report no_verified_static_prefix, not a guessed split. HAR workloads with no explicit label remain unknown; compare only known narrative entries. Earlier HARs may not represent the current preset or live memory.

For exact locally supplied text rather than a preset export, pass --stable-core /path/to/components.json with shape:

```json
{"components":[{"id":"preset/main","kind":"static","text":"Exact locally approved text..."},{"id":"slot/current","kind":"dynamic","text":"Exact current state..."}]}
```

Do not use the example text itself. Include current exported MemoryBooks with the existing --memorybook argument if desired; tagged enabled entries then contest candidates as dynamic using their UID. Unsupported inventories fail closed. Keep source files and HAR local; the report omits text, IDs, hashes and credentials. No provider calls. Existing audit behavior without the options is unchanged.

## Gate before runtime integration

Run:
```bash
node --test test/stable-core.test.js test/component-frame.test.js test/context-budget.test.js test/context-budget-monitor.test.js test/partitioned-snapshot.test.js
```

Obtain the metadata-only report for at least one actual narrative capture. Establish how much of the leading block is eligible, where unknown gaps are, and whether the candidate remains within the existing guards. Only then consider integrating a candidate policy into the session manager. A reliable live source ledger and semantic acceptance across MemoryBooks updates remain unresolved. Do not claim this branch implements stable-core native session reuse.
