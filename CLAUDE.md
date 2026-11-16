# implement-skill-claude

The source of the `/implement` Claude Code skill: a conductor (`SKILL.md`) plus a Workflow script (`implement-idea.js`) that runs a 14-step idea-to-pull-request pipeline. This file is for working on the skill itself. The runtime output the skill writes into *other* projects is described in `README.md`.

## Commands

- Test: `node --test tests/*.test.mjs` (use the glob; a bare `tests/` fails on Windows)
- Lint the workflow, if the `workflow-builder` skill is installed: `python validate_workflow.py implement-idea.js`
- Mutation check: set `IMPLEMENT_WORKFLOW_FILE` to a deliberately broken copy and confirm a test fails

## Layout

- `SKILL.md`: how Claude starts the run, and what to do with every status the workflow returns
- `implement-idea.js`: the state machine, the `SPECIALISTS` registry, all prompts and schemas
- `tests/harness.mjs`: stand-in Workflow runtime. `tests/workflow.test.mjs`: the suite
- `specialist-plugins.txt`: which plugin provides which skill; read only by the installers
- `install.ps1`, `install.sh`: installers (they report specialist coverage and can install it). `tests/installer.test.mjs` drives both through `tests/fake-claude.mjs`, a stand-in CLI
- `README.md`: user documentation

## Rules for `implement-idea.js`

The Workflow runtime enforces these; the tests check them.

- `meta` is a pure literal and the first statement: no template strings, spreads or calls, and no `word (` pattern even inside its strings.
- No `Date.now()`, `Math.random()`, `new Date()`, `require`, `process`, `fs` or `fetch` in the orchestrator. Anything that touches the repo happens inside an `agent()` prompt.
- Prompts must be deterministic functions of the inputs, so resume can reuse them.
- Every loop has a counter bound. `parallel()` takes thunks. Filter `null` results from dead agents.
- Never trust an agent's claim where the script can check it (push SHA, PR URL shape, test evidence).

## Keep these in sync

- Every status returned by `finish()` or `stop()` must be handled in `SKILL.md` (a test checks this).
- Every specialist `key` and every flag must appear in `README.md` (a test checks this).
- `meta.phases` titles must match the `PHASE` table (a test checks this).
- Every bare skill name in a `skills: [...]` list in `implement-idea.js` must appear in `specialist-plugins.txt`, under a plugin or `@builtin` (a test checks this). Adding a specialist skill means updating both.
- `install.ps1` and `install.sh` must behave the same; the installer tests run the same scenarios against both.
- Only the real `claude` CLI can confirm the exact plugin commands. Verified read-only against CLI 2.1.325: `plugin list --json` (a JSON array; it omits claude.ai-synced plugins, so the installers also read `~/.claude/plugins/synced`) and the `--help` of `plugin install` / `plugin marketplace add`. `plugin install` and `plugin marketplace add` themselves have never been run for real; keep the fallback that prints the `/plugin` commands. Never pass `-y` to `plugin install`.
- The step list in `README.md` and the header of `implement-idea.js` are the specification. Change both together.

## Conventions

- `install.ps1` is ASCII only: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
- When testing the installers, always pass `-Target` / `--target` with a scratch folder. Never write into the real `~/.claude/skills` while testing.
- `git status` clean and tests green before committing. Do not commit `.claude/runs/`.
