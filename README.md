# /implement

A Claude Code skill that takes an idea and carries it all the way to a pull request.

You type `/implement add a dark mode toggle to the settings page`. A 14-step pipeline analyses the idea, proposes and plans three solutions, picks the best one, builds it on its own branch, hands the result to specialist skills for UI/UX, backend, security and simplicity, writes and runs tests, debugs failures, has the change reviewed, documents everything in your project's `CLAUDE.md`, then commits, pushes and opens a pull request.

It is built on Claude Code's **Workflow** tool: plain JavaScript decides what happens next and only the individual sub-agent calls spend tokens, so the control flow is deterministic and every limit is enforced in code rather than hoped for in a prompt.

**What you get at the end**

- A pull request (or a pushed branch, or a local commit, depending on what is available and what you asked for).
- A reproducibility record: a rundown of what was built, why, how it was verified and what was *not* verified, written into `CLAUDE.md` and committed with the change.
- An audit trail of every stage under `.claude/runs/<slug>/`.
- An honest report in chat, including every restart, lost sub-agent, skipped specialist and unverified area.

## Contents

[Quick start](#quick-start) · [Requirements](#requirements) · [Installation](#installation) · [Usage](#usage) · [The 14 steps](#the-14-steps) · [Specialist skills](#specialist-skills) · [The CLAUDE.md rundown](#the-claudemd-rundown) · [What comes back](#what-comes-back) · [Safety](#safety) · [Reproducibility](#reproducibility-and-the-audit-trail) · [Configuration](#configuration) · [Development](#development-and-testing) · [Troubleshooting](#troubleshooting) · [Limitations](#limitations)

## Quick start

```powershell
# Windows (PowerShell)
git clone <this repository> ; cd implement-skill-claude
.\install.ps1
```

```bash
# macOS / Linux / WSL
git clone <this repository> && cd implement-skill-claude
bash install.sh
```

Then, in the project you want to change, start a **new** Claude Code session and run a small idea first, without pushing:

```
/implement --stop-before-ship add a --verbose flag that prints each step
```

If the result is what you hoped for, drop the flag next time.

## Requirements

| Needed | Why |
| --- | --- |
| Claude Code with the **Workflow** tool | The pipeline is a workflow script. Depending on your version the tool may be behind an environment variable, `CLAUDE_CODE_WORKFLOWS=1`. If your version has it on by default the variable does no harm. |
| `git` | Branching, committing, pushing. Without a repository the skill still builds, tests and documents, but makes no branch, commit or pull request. |
| `gh` (GitHub CLI), logged in | Opens the pull request. Optional: without it the branch is pushed and you get the exact command to open the pull request yourself. Only GitHub is supported for pull requests. |
| Node.js 20 or newer (developed on 22) | Only to run this repository's own tests. Not needed to use the skill. |
| Other skills (optional) | The specialist passes use them when installed and fall back to a built-in checklist when not. The installers report what is missing and can install it for you: see [Installing the specialist skills](#installing-the-specialist-skills). |

**Enable the Workflow tool.** Add this to `~/.claude/settings.json`, merging it into an existing `env` object if you have one, then restart Claude Code:

```json
{ "env": { "CLAUDE_CODE_WORKFLOWS": "1" } }
```

## Installation

The skill is two files that must sit together in a folder named `implement` inside Claude Code's user skills folder: `SKILL.md` (what Claude reads) and `implement-idea.js` (the workflow). The installers put the folder in place for you.

### Windows

```powershell
.\install.ps1              # junction  ~\.claude\skills\implement  ->  this repository
.\install.ps1 -Mode Copy   # or copy the files instead of linking
```

A junction needs no administrator rights and no Developer Mode. Because it points at the repository, `git pull` updates the skill immediately. If PowerShell refuses to run the script, use `powershell -ExecutionPolicy Bypass -File .\install.ps1`.

### macOS, Linux, WSL

```bash
bash install.sh            # symlink ~/.claude/skills/implement -> this repository
bash install.sh --copy     # or copy the files instead
```

On Git Bash for Windows use `install.ps1`; real symlinks are unreliable there, and `install.sh` will tell you so.

### Manual installation

Put (or link) the repository, or just `SKILL.md` and `implement-idea.js`, at:

| OS | Path |
| --- | --- |
| Windows | `%USERPROFILE%\.claude\skills\implement\` |
| macOS / Linux | `~/.claude/skills/implement/` |

To share the skill with a team instead, use `.claude/skills/implement/` inside a project. The folder must be called `implement` to match the skill name.

### Check it worked

1. Start a **new** Claude Code session. Skills are discovered at session start.
2. Type `/implement`. It should be offered, and with no idea it asks what you want built.
3. If the Workflow tool is missing, the skill says so and stops, rather than pretending.

### Update and uninstall

- Link mode: `git pull`. Nothing else.
- Copy mode: `git pull`, then run the installer again.
- Uninstall: `.\install.ps1 -Uninstall` or `bash install.sh --uninstall`. A link is removed without touching this repository, a copy is removed only if the installer made it, and a folder it did not create is left alone.

Both installers accept `-Force` / `--force` to replace a link that points elsewhere (a foreign folder is renamed to `implement.bak-<timestamp>`, never deleted) and `-Target` / `--target` to install somewhere else.

### Installing the specialist skills

Installing `/implement` does **not** install the skills its specialist passes call. They are optional: a pass whose skills are missing uses a built-in checklist, and the final report says so. They do make the passes better, so the installers handle them in two steps.

**Every install reports coverage, and changes nothing:**

```
Specialist skills (optional: a pass without its skills uses a built-in checklist)
  engineering-skills             installed  senior-frontend senior-backend senior-devops ...
  engineering-advanced-skills    installed  api-design-reviewer observability-designer ...
  product-skills                 installed  ui-design-system ux-researcher-designer
  karpathy-coder                 installed  karpathy-coder karpathy-check
  frontend-design                MISSING    frontend-design
  built into Claude Code         ok         simplify security-review code-review
```

A plugin counts as installed whatever marketplace it came from, so nothing you already have is installed a second time. Two sources are combined: `claude plugin list --json`, and the plugins synced from your claude.ai account, which live in `~/.claude/plugins/synced`. Claude Code loads the synced ones in every session, but `plugin list` does not report them (on CLI 2.1.325 it printed `[]` while four of them were active), so the installer reads them from disk. If the `claude` command is missing or cannot list, it falls back to reading every `plugin.json` under `~/.claude/plugins`, except marketplace clones, which contain a `plugin.json` for every plugin on offer whether or not it is installed.

**To install what is missing**, ask for it:

```powershell
.\install.ps1 -InstallSpecialists            # shows the sources, then asks [y/N]
.\install.ps1 -InstallSpecialists -Yes       # no prompt (required when not interactive)
.\install.ps1 -InstallSpecialists -ClaudeCli "C:\path\to\claude.exe"   # if claude is not on PATH
```
```bash
bash install.sh --install-specialists [--yes] [--claude-cli /path/to/claude]
```

This runs `claude plugin marketplace add <source>` once per source, then `claude plugin install <plugin>@<marketplace>` for each missing plugin, and exits with status 2 if any step failed. If the `claude` command cannot be found, it installs nothing and prints the equivalent `/plugin ...` commands to paste into a Claude Code session instead. That is the normal situation when you use the VS Code extension, which does not put `claude` on your `PATH`.

The plugins come from `specialist-plugins.txt`, the smallest set that covers every skill named in `implement-idea.js`:

| Plugin | Marketplace (source) | What `/implement` uses it for |
| --- | --- | --- |
| `engineering-skills` | `claude-code-skills` (`alirezarezvani/claude-skills`) | `senior-frontend`, `senior-backend`, `senior-devops`, `senior-security`, `ai-security`, `a11y-audit`, `tdd-guide`, `senior-qa`, `code-reviewer`, `adversarial-reviewer` |
| `engineering-advanced-skills` | `claude-code-skills` (`alirezarezvani/claude-skills`) | `api-design-reviewer`, `database-designer`, `migration-architect`, `performance-profiler`, `docker-development`, `terraform-patterns`, `security-guidance`, `dependency-auditor`, `focused-fix`, `pr-review-expert` and more |
| `product-skills` | `claude-code-skills` (`alirezarezvani/claude-skills`) | `ui-design-system`, `ux-researcher-designer` |
| `karpathy-coder` | `claude-code-skills` (`alirezarezvani/claude-skills`) | the `karpathy-check` command |
| `frontend-design` | `claude-plugins-official` (`anthropics/claude-plugins-official`) | the `ui-ux` pass |
| built in | none | `simplify`, `security-review`, `code-review` |

**Read this before accepting.**

- **They are third-party code.** All but `frontend-design` come from one open-source repository that is not Anthropic's. Skills run with your permissions inside your repositories, and the specialist passes are told to follow them. Look at the source first. The installer prints each source and asks before it installs anything.
- **They are large.** The three bundles contain about 150 skills, and each skill's one-line description is loaded into every Claude Code session, not only `/implement` runs. If that bothers you, skip them: the built-in checklists work without any of this.
- **What I checked, and when.** At version 2.9.0, the version I inspected, none of the four `claude-code-skills` plugins declares a plugin-level hook or MCP server (the few `hooks.json` and `.mcp.json` files in them sit inside individual sub-skill folders, where Claude Code does not load them as hooks). A later version can change that. The standalone `security-guidance` plugin is deliberately left out because it ships a hook; its skill is already inside `engineering-advanced-skills`.
- **Manual equivalent**, inside Claude Code: `/plugin marketplace add alirezarezvani/claude-skills`, then `/plugin install engineering-skills@claude-code-skills`, and likewise for the others.

## Usage

```
/implement <idea> [flags]
```

Everything after `/implement` is the idea, verbatim, apart from flags at the very start or very end.

| Flag | Effect |
| --- | --- |
| `--gate-plan` | Pause after the plan is chosen (step 4) and ask you for go or no-go, with the plan and scores, before anything is built. |
| `--stop-before-ship` | Build, verify and commit locally on the branch, then stop. Nothing is pushed. |
| `--no-claude-md` | Do not write the rundown into `CLAUDE.md`. |
| `--specialists=auto` | Default. Pick specialist passes from what the change touched. |
| `--specialists=none` | Skip all specialist passes. |
| `--specialists=ui-ux,security` | Run exactly these, in registry order. |

Examples:

```
/implement add rate limiting to the public API
/implement --gate-plan migrate the settings page from class components to hooks
/implement --specialists=security,simplify fix the path handling in the upload endpoint
/implement --stop-before-ship --no-claude-md prototype a CSV export
```

**Before it starts**, the skill checks that the working tree is clean (it offers to commit, stash or abort if not), that you are on the base branch, picks a slug, creates the run directory and excludes it from git locally. Then it runs without further questions unless it hits a genuinely scope-changing ambiguity, a plan gate you asked for, or a failure it cannot resolve.

**Cost and time:** a run takes minutes, not seconds. A clean run uses about 22 sub-agents, up to about 27 when every specialist applies, and roughly 6 more for each review restart. `--specialists=none` saves two.

## The 14 steps

| # | Step | What happens |
| --- | --- | --- |
| 1 | **Analyse** | Reads the repo, restates the idea as goals, non-goals and acceptance criteria, lists assumptions and open questions, and finds the test, lint and build commands. Stops with `needs_human` only for a scope-changing question with no safe default. |
| 2 | **Propose** | Three independent proposers, each with a different stance: minimal change, idiomatic to this codebase, robust. |
| 3 | **Plan** | One detailed plan per candidate: ordered steps, exact files, tests, risks, how each acceptance criterion is met. |
| 4 | **Choose** | Three judges score every plan on correctness and risk, simplicity, and fit. The highest mean wins; ties go to the smaller change. A winner below 7/10 or with a blocker gets its top two plans refined and re-judged, with at most `planRounds` judging rounds in total. A final pass folds the feedback in and writes the rationale. *Optional gate here.* |
| 5 | **Branch** | Creates `implement/<slug>` from the base branch. Refuses if the tree is not clean. |
| 6 | **Build** | Implements the plan, with its tests, without committing. Retries up to `build` times if it cannot finish. A build that changes no files is rejected. |
| 7 | **Specialists** | Runs the [specialist passes](#specialist-skills) that apply, one after another on the same working tree. |
| 8 | **Test** | Writes missing tests, then runs the real test, lint, type-check and build commands. A reported pass with no command that exited 0 is not believed. |
| 9 | **Debug** | Fixes failing checks, up to `debug` attempts per cycle. Does not weaken tests to make them pass. |
| 10 | **Review** | Three read-only reviewers (correctness and plan conformance; simplicity and conventions; security, failure modes and test adequacy). A separate skeptic tries to refute every blocker and major finding; only the ones it cannot refute count. |
| 11 | **Fix** | Fixes the confirmed findings, then goes back to step 8. Each pass counts as a **restart**. |
| 12 | **Document** | Writes the rundown into `CLAUDE.md` and the pull request description. |
| 13 | **Commit** | One commit of the verified work, following the repository's message style, never with `--no-verify`. |
| 14 | **Ship** | Pushes, confirms the remote SHA equals the local commit, then opens the pull request with `gh`. |

```
 1 Analyse -> 2 Propose x3 -> 3 Plan x3 -> 4 Choose --(optional gate)--> 5 Branch -> 6 Build
                                                 ^ refine, up to planRounds          |
                                                                                     v
 14 Ship <- 13 Commit <- 12 Document <---- pass ---- 10 Review <- 8 Test/9 Debug <- 7 Specialists
                                                        |              ^
                                                        +-- 11 Fix ----+   (a restart, counted)
```

Steps 1 to 4 can be skipped on resume: after a plan gate the workflow is started again with the approved plan and picks up at step 5.

**Limits** (all enforced by the script, all configurable, see [Configuration](#configuration)): `build` 3 attempts, `debug` 3 attempts per cycle, `test` 3 cycles, `review` 3 rounds, `planRounds` 3 rounds, `totalRestarts` 6 across the whole run. Hitting any limit ends the run as `escalated` with the reason and the step it stopped at. It never loops silently.

## Specialist skills

Step 7 hands the finished build to other skills, one concern at a time. Each pass is a sub-agent that is told to invoke the listed skills through the Skill tool, in order, using the first one or two that are installed and fit. Names are matched with or without a plugin prefix, so `senior-backend` also finds `engineering-skills:senior-backend`.

**Nothing breaks if a skill is missing.** If none of the listed skills exist, the pass applies a short built-in rubric instead and reports `fallback_used`. The final report and the rundown say which passes ran on a real skill and which on the fallback, so you always know what you actually got. To get the real skills, see [Installing the specialist skills](#installing-the-specialist-skills).

| Key | Concern | Selected when | Skills tried, in order |
| --- | --- | --- | --- |
| `ui-ux` | Hierarchy, design-system consistency, states, responsiveness, accessibility, microcopy | The change touches UI files (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.css`, `.html`, `components/`, `pages/`, ...) or the build says it touched UI | `frontend-design`, `senior-frontend`, `ui-design-system`, `ux-researcher-designer`, `a11y-audit` |
| `backend` | Validation, error handling, API shape, data access, idempotency, observability | Server code (`api/`, `routes/`, `controllers/`, `services/`, ...) or the build says so | `senior-backend`, `api-design-reviewer`, `observability-designer` |
| `data` | Migration safety, constraints, indexes, backfills | `.sql`, `migrations/`, `prisma/`, `schema/` | `database-designer`, `database-schema-designer`, `sql-database-assistant`, `migration-architect` |
| `performance` | Clear complexity problems introduced by the change | The build says it touched a hot path | `performance-profiler` |
| `devops` | Dockerfiles, CI, infrastructure as code | `Dockerfile`, workflows, `terraform`, `helm`, `k8s` | `senior-devops`, `docker-development`, `ci-cd-pipeline-builder`, `terraform-patterns`, `helm-chart-builder` |
| `security` | Injection, authn/authz, secrets, dependencies, LLM-specific risks | **Always**, unless the change is documentation only | `security-review`, `security-guidance`, `senior-security`, `ai-security`, `dependency-auditor`, `env-secrets-manager` |
| `simplify` | Dead code, needless abstraction, duplication, smaller diff | **Always**, unless documentation only. Runs **last** on purpose | `simplify`, `karpathy-check`, `karpathy-coder` |

Selection is deterministic: the union of what the build agent reports it touched and what the changed file paths match. Passes run in the table's order because they edit the same working tree, so they cannot run in parallel.

Rules every pass is held to: only code changed by this run, no new features, no public API changes unless fixing a defect, **doing nothing is a valid outcome**, and run the project's quick checks after editing. Step 8 then tests the result, so a specialist that breaks something is caught.

Other stages use skills too: the tester consults `tdd-guide`, `senior-qa` and `api-test-suite-builder`; the debugger consults `focused-fix`; the three reviewers consult `code-reviewer`, `code-review`, `pr-review-expert`, `karpathy-check`, `adversarial-reviewer`, `security-review` and `security-guidance`, for analysis only.

### Choosing and adding specialists

- Per run: `--specialists=none`, or `--specialists=ui-ux,security`.
- Permanently: edit the `SPECIALISTS` list near the top of `implement-idea.js`. Each entry is a key, a title, a goal, the `touch` flag and `paths` pattern that select it, the `skills` to try and a fallback `rubric`. Add an entry to add a specialist; reorder entries to change the run order; replace names in `skills` to prefer your own.
- Keep skill names bare. A name that is not installed on a given machine is simply skipped.

## The CLAUDE.md rundown

In step 12 the skill writes a full account of the run into the **target project's** `CLAUDE.md`, so that a future session, or a colleague, knows what was made and how to rebuild the reasoning. It is committed together with the change, so it is part of the pull request.

How it behaves:

- Writes to `CLAUDE.md` at the repository root. If only `.claude/CLAUDE.md` exists it uses that. If neither exists it creates `CLAUDE.md`.
- Everything lives under one heading, `## /implement run log`, and each run is wrapped in marker lines (`<!-- implement:run:<slug>:start -->` and `...:end -->`).
- **It never edits, deletes or reorders anything outside its markers.** Running the same slug again replaces only that run's block.
- The documentation agent is given a ledger of structured facts from the run and told to trust `git` over the ledger and to use nothing else. Failures, skipped steps and unverified areas are required content.
- `--no-claude-md` turns it off. The pull request description is still prepared.

Each entry has these sections, in order: request (verbatim), what was built, why this approach and what was rejected, how it works, files, how to run and test, specialist passes (with the skill used or the fallback), verification (verified and *not* verified), review, assumptions and open questions, honesty flags, and a **Reproduce** section with the exact invocation, flags, limits, model settings, skill version, audit directory and base commit. Entries are kept to about 60 lines.

*An illustrative entry (hand-written for this README, not the output of a real run):*

```markdown
## /implement run log

<!-- implement:run:dark-mode-toggle:start -->
### Dark mode toggle (dark-mode-toggle)
2026-11-15 · branch `implement/dark-mode-toggle` · base `main` @ 3f9c2ab

### Request
> add a dark mode toggle to the settings page

### What was built
A theme toggle in Settings that switches between light, dark and system, persists the
choice in localStorage and applies it before first paint to avoid a flash.

### Why this approach
Idiomatic: reuses the existing CSS variables and `ThemeProvider`. Rejected: a CSS-only
`prefers-color-scheme` approach (no user override), and a runtime style-injection library
(new dependency for little gain).

### Files
| Path | Change | Purpose |
| --- | --- | --- |
| src/theme/ThemeProvider.tsx | modified | stores and applies the chosen theme |
| src/settings/ThemeToggle.tsx | created | the control |
| src/theme/ThemeProvider.test.tsx | created | persistence and system-default tests |

### Specialist passes
| Concern | Skill | Effect |
| --- | --- | --- |
| ui-ux | frontend-design | added focus-visible ring, labelled the toggle |
| security | built-in rubric (security-review not installed) | no findings |
| simplify | simplify | removed an unused context field |

### Verification
Ran `npm test` (41 passed) and `npm run lint` (clean). Verified: persistence, system default.
**Not verified:** appearance in a real browser; Safari private mode (localStorage may throw).

### Honesty flags
Restarts: 1 (review found the toggle was not keyboard operable; fixed). Caveat: security
pass used the built-in rubric.

### Reproduce
`/implement add a dark mode toggle to the settings page` · skill 1.0.0 · limits default ·
audit trail `.claude/runs/dark-mode-toggle/`
<!-- implement:run:dark-mode-toggle:end -->
```

**A trade-off to know about:** Claude loads `CLAUDE.md` into every session in that project, so a long run log costs tokens each time. Entries are short for that reason. Prune old entries when they stop being useful, or use `--no-claude-md` for throwaway work.

## What comes back

| `status` | Meaning | What you get |
| --- | --- | --- |
| `shipped` | Pushed, remote SHA confirmed, pull request opened | `pr_url`, plus the full report |
| `shipped_no_pr` | Pushed and confirmed, but no pull request (no `gh`, not logged in, not GitHub) | `compare_url` and `fallback_command` |
| `built_not_shipped` | Built, verified and (in a repository) committed, but not pushed: `--stop-before-ship`, no remote, or not a repository | `branch`, `note` |
| `awaiting_gate` | `--gate-plan`: the plan is chosen and waiting for you | the plan, scores, rationale; resume with your go |
| `needs_human` | Step 1 found a scope-changing question with no safe default | `problem.open_questions` and `problem.assumptions` |
| `escalated` | A limit was hit or a step could not complete | `reason`, `stopped_at_step`, `test_report` or `open_findings`, `branch`, `artefacts` |
| `aborted` | A reviewer asked to stop and the skeptic agreed the change is fundamentally wrong or unsafe | `reason` |
| `push_failed` | The push was refused, could not be confirmed, or the push agent died | `push_state` (`unknown`, `not_pushed`, `unverified`), `fallback_command` |
| `error` | No idea, or an incomplete resume | `reason` |

Every result also carries `partial` and `total_restarts` (review loops restarted), `degraded` (sub-agents that died and were retried or lost), `caveats`, `branch`, `artefacts` and `version`. The skill reports all of them. A `push_failed` with `push_state: unknown` is reported as exactly that: the skill does not claim the branch is on the remote when it cannot know.

An `escalated` or `aborted` run is not retried automatically, because a loop that hit its cap will hit it again. Nothing is committed before step 13, so partial work sits uncommitted on the branch; the skill tells you and offers to discard it, but never does so unasked.

## Safety

**What a run does on its own, with no further confirmation:** creates a branch, edits files, runs your tests and build (so whatever those commands do, they do), commits, pushes the branch, opens a pull request, and edits `CLAUDE.md`. The skill tells you this before it starts. Use `--stop-before-ship` to keep everything local.

**What the agents are instructed never to do:** force-push or push to the base branch; use `git reset --hard`, `git clean -f` or `git branch -D`; bypass hooks with `--no-verify`; commit secrets, `.env` files or build output; touch files outside the repository; ask you questions mid-run.

Be clear about what that is: **instructions to language-model agents, not a sandbox.** The strongest guarantees are the ones enforced in the script, namely every loop limit, the clean-tree check, the SHA comparison that decides whether a push counts, rejecting a pull request URL that is not a pull request URL, and rejecting a "tests passed" claim with no successful command behind it. For anything that matters, also rely on your own controls: branch protection, required reviews, CI, and Claude Code's permission modes. Sub-agents run commands in your repository, so choose a permission mode you are comfortable with and try the skill on a throwaway repository first.

Other protections: the run directory is excluded through `.git/info/exclude`, so the audit trail can never end up in the pull request and no tracked file is edited to achieve that; a dirty tree is never carried into the branch; and the working tree check happens twice, in the skill and again in the branch agent.

## Reproducibility and the audit trail

Language models are not deterministic, so running the same idea twice will not give identical code. What *is* reproducible is the **process** and the **record**:

- The orchestration is plain JavaScript with no clock and no randomness. Prompts depend only on the inputs, so Workflow's resume cache can reuse them (a test checks that two runs produce identical prompts).
- The `CLAUDE.md` entry records the invocation, flags, limits, model settings, skill version, base commit, the plan that won and why, and what was and was not verified.
- `.claude/runs/<slug>/` holds the stage-by-stage write-ups, written by the sub-agents themselves:

| File | Step |
| --- | --- |
| `01-analysis.md` | analysis, assumptions, open questions |
| `02-candidate-<stance>.md` | the three proposals |
| `03-plan-<n>.md` | the plans |
| `04-judge-r<round>-<lens>.md`, `04-chosen-plan.md` | the scoring and the final plan |
| `06-build.md`, `07-<specialist>.md` | the build and each specialist pass |
| `08-test-<n>.md`, `09-debug-<cycle>-<n>.md` | test runs and debug logs |
| `10-review-r<round>-<lens>.md`, `10-verify-r<round>.md`, `11-fix-<n>.md` | reviews, the skeptic and fixes |
| `pr-body.md` | the pull request description |

This directory is local and never committed. If a run dies partway in the same session, Workflow can resume it from its run id; cached sub-agent results are reused and only the remainder re-runs.

## Configuration

Defaults live in `implement-idea.js` and in the `args` block of `SKILL.md`.

**Limits** (`args.limits`):

| Limit | Default | Meaning |
| --- | --- | --- |
| `totalRestarts` | 6 | Review-driven restarts allowed in the whole run, including any carried over from a plan gate. `0` allows none. |
| `build` | 3 | Attempts at step 6 |
| `debug` | 3 | Debug attempts per test cycle |
| `test` | 3 | Test cycles |
| `review` | 3 | Review rounds |
| `planRounds` | 3 | Judge and refine rounds at step 4 |

**Models** (`MODELS` in the script, or `args.models`): thinking-heavy roles use `inherit`, meaning whatever model your session runs. Mechanical roles (`docs`, `git`) use `sonnet`. Change a value to `opus`, `haiku` or a full model id to trade cost and quality.

## Development and testing

```
SKILL.md              the skill: how Claude starts the run and handles every result
implement-idea.js     the workflow: the 14-step state machine and the specialist registry
specialist-plugins.txt  which plugins provide the specialist skills (read by the installers)
install.ps1/.sh       installers
tests/harness.mjs     a stand-in Workflow runtime with scripted agents
tests/fake-claude.mjs a stand-in claude CLI for the installer tests
tests/*.test.mjs      the test suite
CLAUDE.md             notes for working on this repository
```

```bash
node --test tests/*.test.mjs      # use the glob: on Windows a bare "tests/" is read as a module
```

The harness runs the real script against fake `agent()` / `parallel()` / `phase()` globals and checks every scripted answer against the script's own JSON schemas. The suite covers each status the workflow can return, every loop limit, the retry and "agent died" paths, the specialist selection rules, the push verification and the honesty checks. Tests keep the docs and data honest: every status must appear in `SKILL.md`, every specialist key and flag in this README, and every skill the workflow names in `specialist-plugins.txt`. A separate suite drives `install.ps1` (on Windows) and `install.sh` (where bash exists) against a stand-in `claude` CLI, covering the coverage report, the confirmation gate, partial failures and the no-CLI path.

**What those installer tests cannot prove** is that the real `claude` CLI behaves exactly as the stand-in does. Checked so far against the real CLI (2.1.325, read-only): `plugin list --json` exists and prints a JSON array, and the `--help` text of `plugin install` and `plugin marketplace add` matches the commands the installers run. That check also showed `plugin list` leaving out claude.ai-synced plugins, which the installers now handle (see above). **Not yet run for real:** `plugin marketplace add` and `plugin install` themselves, because they change your configuration. If an install fails, the installer prints the `/plugin` commands to run by hand. Note that the installers deliberately do not pass `-y` to `plugin install`, so a plugin whose marketplace declares an install command is refused rather than silently accepted.

To prove the tests can fail, point them at a broken copy with `IMPLEMENT_WORKFLOW_FILE=/path/to/copy.js`.

**What the tests do not prove.** They verify control flow with scripted agents. They cannot tell you what a real model does with the prompts. Treat the first runs on a real repository as part of testing.

Workflow files have rules the runtime enforces: `meta` must be a pure literal and the first statement, and the script may not use `Date.now()`, `Math.random()`, `require` or `process`. The tests check these. If you have the `workflow-builder` skill, `python validate_workflow.py implement-idea.js` lints the same rules.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The skill says the Workflow tool is not available | Set `CLAUDE_CODE_WORKFLOWS=1` (see [Requirements](#requirements)) and restart Claude Code. |
| `/implement` is not offered | Check that `~/.claude/skills/implement/SKILL.md` exists, the folder is named `implement`, and start a **new** session. |
| "Workflow not found" | The skill always starts the script by `scriptPath`. If you launch it by name, the registry is built at session start, so restart the session. |
| "scriptPath must be a script path this tool returned, or a file you can already read" | The Workflow tool refuses a script outside the working directory and the directories you added, and `~/.claude/skills/implement/` is usually neither. The skill copies `implement-idea.js` into `.claude/runs/<slug>/` and starts that copy, with the full script passed inline as a fallback. If you see this error, the session is running an older `SKILL.md`: start a new session. |
| `install.ps1` is blocked | `powershell -ExecutionPolicy Bypass -File .\install.ps1` |
| No pull request, `shipped_no_pr` | Install `gh` and run `gh auth login`, or open the pull request with the `compare_url` or `fallback_command` you were given. |
| The skill asks about uncommitted changes | By design. It would otherwise carry them into the branch and the pull request. Commit, stash or abort. |
| A specialist always uses the built-in rubric | The listed skills are not installed on this machine. Run the installer again with `-InstallSpecialists` / `--install-specialists`, or edit that specialist's `skills` list in the script. |
| `-InstallSpecialists` says the claude command was not found | Common with the VS Code extension, which does not put `claude` on `PATH`. Pass `-ClaudeCli <path>` / `--claude-cli <path>`, or paste the `/plugin` commands it printed into a Claude Code session. |
| A plugin installs but its skills are not used | Restart Claude Code. New plugins load at session start. |
| `node --test tests/` fails with "Cannot find module" | Use `node --test tests/*.test.mjs`. |
| A run escalated | Read `reason` and `stopped_at_step`, then the matching file in `.claude/runs/<slug>/`. Fix the cause, or raise the relevant limit, and run again. |

## Limitations

- One run at a time per repository. Runs share one working tree.
- Pull requests are GitHub only, through `gh`. Other hosts get the push and a compare hint at best.
- Specialist passes are sequential, so they add wall-clock time.
- Quality depends on the model and on how well your repository documents its test and build commands. A project with no runnable checks gets `applicable: false` and low confidence, stated plainly, not a made-up pass.
- The `CLAUDE.md` run log grows with every run; see the trade-off above.
- The step list in this README and the script is the specification. If you change the steps, change both.
