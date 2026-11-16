---
name: implement
description: Hand an implementation idea to a self-driving pipeline that analyses it, proposes and plans solutions, builds on a branch, runs specialist passes (UI/UX, backend, data, performance, devops, security, simplicity) through other installed skills, tests, debugs, reviews, writes a full rundown into CLAUDE.md, then commits, pushes and opens a GitHub pull request when working in a repository. Use when the user types /implement followed by an idea.
argument-hint: "<idea> [--gate-plan] [--stop-before-ship] [--no-claude-md] [--specialists=auto|none|ui-ux,security,...]"
disable-model-invocation: true
---

# /implement — self-driving implementation pipeline

The user has given you an idea to implement. **Everything after `/implement` is that idea, verbatim**, apart from the flags below. Do not summarise or reinterpret it: step 1 of the pipeline analyses it and your paraphrase would only be a lossy copy. If the user typed nothing after `/implement`, ask what they want built and stop.

This skill is a thin conductor. All the work happens in the workflow `implement-idea.js`, which sits next to this file. It is a deterministic state machine running 14 steps: analyse, propose, plan, choose, branch, build, specialist passes, test, debug, review, fix, document, commit, ship. Your job is to start it safely and handle every way it can stop. `README.md` has the full step list.

## Flags

Recognise these only as standalone tokens at the very start or very end of what the user typed. Remove them from the idea. A flag-looking token in the middle of the idea belongs to the idea.

- `--gate-plan` pause after the plan is chosen and ask for go/no-go (`gatePlan: true`)
- `--stop-before-ship` build, verify and commit locally, but do not push (`stopBeforeShip: true`)
- `--no-claude-md` skip the CLAUDE.md rundown (`claudeMd: false`)
- `--specialists=auto|none|<keys>` default `auto`; keys are comma separated, for example `ui-ux,security`

## Before running

**0. Check the Workflow tool exists.** If the `Workflow` tool is not available in this session, stop. Tell the user to set `CLAUDE_CODE_WORKFLOWS=1` (see the README) and restart Claude Code. Do not imitate the pipeline by hand.

**1. Read the git facts.** Run `git rev-parse --is-inside-work-tree`. If it fails, this is not a repository: set `git.isRepo` to false, tell the user there will be no branch, commit or pull request, and skip to step 3. Otherwise collect:

- `baseBranch`: `git symbolic-ref --short refs/remotes/origin/HEAD` without the `origin/` prefix; if that fails, `main`, then `master`, whichever exists; else the current branch.
- `remote`: `origin` if `git remote` lists it, else the first remote, else `null`.
- If `git branch --show-current` is not `baseBranch`, use AskUserQuestion: "Switch to <base> and continue", "Use <current> as the base (the pull request will target it)", or "Abort".

**2. Check the working tree is clean.** Run `git status --porcelain`. If it is not empty, STOP and use AskUserQuestion; do not improvise. The pipeline branches from the base, and `git switch -c` carries uncommitted changes onto the new branch, which would silently put unrelated work into the pull request. Offer:

- "Commit them to <base> first": `git add` the listed paths and commit with a message the user supplies, then continue.
- "Stash them": `git stash push -u -m "pre-implement-<slug>"`, then continue. Give the user the exact `git stash pop` command for afterwards.
- "Abort": stop and explain why.

**3. Slug, run directory, exclusion.** The slug is short kebab-case from the idea: lowercase, runs of non-alphanumerics become one `-`, at most 40 characters. If `.claude/runs/<slug>` already exists append `-2`, `-3`, and so on; never overwrite an earlier audit trail. Create `.claude/runs/<slug>/`. In a repository, add `.claude/runs/` to the file printed by `git rev-parse --git-path info/exclude` if it is not already there. This keeps the audit trail out of `git status` and out of the pull request without editing any tracked file.

Then copy `implement-idea.js` from this skill's base directory (shown when the skill loads; else `~/.claude/skills/implement/`) to `.claude/runs/<slug>/implement-idea.js`, and note the **absolute** path of that copy. The Workflow tool only loads a `scriptPath` that the session can already read, meaning the working directory or a directory the user added, and the skill folder is usually neither. Copying with a shell command (`cp` / `Copy-Item`) keeps the 70 KB script out of your context and byte-identical; do not retype it. The copy also records exactly which pipeline version ran.

**4. Warn the user.** This is a multi-minute, multi-agent run (roughly 20 to 25 subagents on a clean run, more with restarts). On its own it will create a branch, edit files, run your tests, commit, push, open a pull request and add an entry to CLAUDE.md. Mention `--stop-before-ship` if they want to look first. Then start it without asking again.

## Run the pipeline

Use the **absolute** path of the copy made in step 3, `<working directory>/.claude/runs/<slug>/implement-idea.js`, not the file in the skill folder (a path outside the working directory is refused with "scriptPath must be a script path this tool returned, or a file you can already read"). Always use `scriptPath`: the workflow registry is built at session start, so `name: "implement-idea"` fails with "Workflow not found" for a file that appeared later.

If `Workflow` still refuses the `scriptPath`, Read the copy and pass its full text unchanged as the `script` input instead, with the same `args`. Never edit the script on the way.

```
Workflow({
    scriptPath: "<absolute path to .claude/runs/<slug>/implement-idea.js>",
    args: {
        idea: "<the user's idea, verbatim, flags removed>",
        slug: "<slug>",
        runDir: ".claude/runs/<slug>",
        invocation: "/implement <exactly what the user typed, flags included>",
        date: "<today as YYYY-MM-DD>",
        git: { isRepo: true, baseBranch: "<base>", remote: "<remote or null>" },
        gatePlan: false,
        stopBeforeShip: false,
        claudeMd: true,
        specialists: "auto",
        limits: { totalRestarts: 6, build: 3, debug: 3, review: 3, test: 3, planRounds: 3 }
    }
})
```

## Handle what comes back

The workflow returns `status`. Every value it can return:

**`needs_human`**: step 1 found a scope-changing ambiguity with no safe default. Show `problem.open_questions` and `problem.assumptions`, ask which assumption to take, then re-run this whole skill with their answer appended to the idea.

**`awaiting_gate`**: only with `--gate-plan`. Present `chosen.rationale`, the winning plan `chosen.plan` and the scores `chosen.scores`. Ask for go or no-go, and for any notes. On go, run the same script again with the same args, `gatePlan: false`, and everything carried forward (add the user's notes to `feedback` as `{ step: 4, source: "user", text }`):

```
carry: { problem, candidates, plans, chosen, feedback, totalRestarts: <result.totalRestarts>, nextStep: 5 }
```

On no-go, ask what to change and re-run the whole skill with that folded into the idea.

**`escalated`** or **`aborted`**: a loop hit its limit, a step could not complete, or a confirmed review said abort. Report `reason` and `stopped_at_step` honestly, plus `test_report` or `open_findings` when present. Point to `artefacts` for the trail and to `branch`. Nothing is committed before step 13, so any partial work sits uncommitted in the working tree of that branch and the user is still checked out on it: say so, and offer to discard it, but never discard it unasked. Do **not** retry automatically; a loop that hit its cap will hit it again.

**`push_failed`**: check `push_state`. `unknown` means the push agent died twice and we do not know whether the push ran: say exactly that and never claim the branch is on the remote. `not_pushed` or `unverified` means the push was refused or could not be confirmed against the local commit; give `reason`. In every case give `fallback_command` and say that `branch` exists locally with the commit in `commit.sha`.

**`built_not_shipped`**: nothing was pushed, by design (`--stop-before-ship`, no remote, or not a repository). Read `note` to the user. If a commit exists, the work is committed locally on `branch`; give `fallback_command` when present.

**`error`**: no usable input reached the workflow, or `carry` was incomplete. Give `reason` and ask what the user wants built.

**`shipped_no_pr`** and **`shipped`**: see the report below.

## Your final report

Tell the user plainly, without inflation:

- **What was built**: one or two sentences from `chosen.rationale`.
- **The pull request.** If `pr_created` is true give `pr_url` (and say if `pr_preexisting`). If it is false say so plainly: the branch was pushed but no pull request exists yet. Give `compare_url` when present and `fallback_command`. Never present a guessed URL as confirmed; `pr_url` is reliable only when `pr_created` is true.
- **Specialist passes**: from `specialists`, which ran, which skill each used, and which fell back to the built-in rubric because no matching skill was installed. A pass with `ran: false` did not happen.
- **Test evidence**: `test_report.confidence`: what was actually verified and what was not. If `test_report.applicable` is false, say testing was not applicable and repeat `not_applicable_reason`.
- **Review**: `review.rounds`, what was fixed, what remains.
- **Honesty flags**: if `partial` is true, review loops restarted before shipping; say so and give `total_restarts`. If `degraded` is not empty, subagents died and were retried or lost; list what it names, because a missing reviewer is a review that did not happen. Report every entry of `caveats`. A report that reads as fully verified when it is not is worse than no report.
- **CLAUDE.md**: `claude_md.path` and whether it was updated, so the user knows what changed in a file Claude loads every session.
- **Where things are**: `artefacts` (the run directory with the full analysis, plans, reviews and debug logs), `branch` (the user is now on it) and `commit.sha`.
- If you stashed their work earlier, remind them of the `git stash pop` command.

## Notes

- The pipeline follows the project's own CLAUDE.md rules. It commits once the work is verified (step 13) and pushes at the end (step 14). That split is deliberate: a push and the pull request that depends on it are one step, so a push that advances nothing can never be mistaken for a shipped pull request.
- To change the pipeline, edit `implement-idea.js` directly. It is plain JavaScript with no build step. To add or change a specialist, edit the `SPECIALISTS` list near the top. Run `node --test tests/*.test.mjs` after any change.
