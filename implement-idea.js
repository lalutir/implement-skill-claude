// =============================================================================
// implement-idea.js - the workflow behind the /implement skill
//
// A deterministic state machine for Claude Code's Workflow tool. Plain JavaScript
// decides what happens next; only the leaf agent() calls spend tokens. The
// orchestrator has no filesystem, shell or network access, so everything that
// touches the repository happens inside an agent() call.
//
// THE 14 STEPS
//    1 Analyse     restate the idea, list assumptions and open questions
//    2 Propose     three independent candidate solutions
//    3 Plan        one detailed plan per candidate
//    4 Choose      judge panel scores the plans, the best one is finalised
//      (optional gate: stop and ask the human to approve the plan)
//    5 Branch      create implement/<slug> from the base branch
//    6 Build       implement the chosen plan
//    7 Specialists UI/UX, backend, data, performance, devops, security, simplify
//    8 Test        write missing tests, run the real checks
//    9 Debug       fix failing checks, bounded
//   10 Review      three read-only reviewers, findings verified by a skeptic
//   11 Fix         address confirmed findings, then back to step 8 (a restart)
//   12 Document    write the rundown into CLAUDE.md and the pull request text
//   13 Commit      one commit of the verified work
//   14 Ship        push the branch and open a pull request
//
// ARGS (all optional except idea; the /implement skill fills them in)
//   idea           the user's idea, verbatim
//   slug, runDir   kebab-case id and the audit directory, default .claude/runs/<slug>
//   invocation     the raw "/implement ..." text, recorded for reproducibility
//   date           YYYY-MM-DD, recorded in the rundown (the sandbox has no clock)
//   git            { isRepo, baseBranch, remote }  remote null means no remote
//   gatePlan       stop after step 4 with status awaiting_gate
//   stopBeforeShip stop after the local commit, do not push
//   claudeMd       false skips the CLAUDE.md rundown (default true)
//   specialists    "auto" (default), "none", or a list / comma string of keys
//   limits         { totalRestarts, build, debug, review, test, planRounds }
//   models         optional per-role model overrides, see MODELS below
//   carry          { problem, candidates, plans, chosen, feedback, totalRestarts,
//                    nextStep } to resume at step 5 after the gate
//
// RETURNS an object with a status of: needs_human, awaiting_gate, escalated,
// aborted, push_failed, built_not_shipped, shipped_no_pr, shipped or error.
// Every result also carries branch, artefacts, partial, total_restarts,
// degraded and caveats so the caller can report honestly.
// =============================================================================

export const meta = {
  name: 'implement-idea',
  description: 'Self-driving implementation pipeline. Analyses an idea, proposes and plans solutions, builds on a branch, runs specialist passes for UI and UX, backend, security and simplicity, tests, debugs, reviews, documents the run in CLAUDE.md, then commits, pushes and opens a pull request.',
  whenToUse: 'Started by the /implement skill with idea, slug, runDir and git settings in args. Not meant to be launched by hand.',
  phases: [
    { title: 'Analyse', detail: 'Step 1. Read the repo, restate the idea, list assumptions and open questions' },
    { title: 'Propose', detail: 'Step 2. Three independent candidate solutions' },
    { title: 'Plan', detail: 'Step 3. One detailed plan per candidate' },
    { title: 'Choose', detail: 'Step 4. Judge panel scores the plans and the winner is finalised' },
    { title: 'Branch', detail: 'Step 5. Create the implement branch from the base branch' },
    { title: 'Build', detail: 'Step 6. Implement the chosen plan' },
    { title: 'Specialists', detail: 'Step 7. UI and UX, backend, data, performance, devops, security and simplicity passes' },
    { title: 'Test', detail: 'Step 8. Write missing tests and run the real checks' },
    { title: 'Debug', detail: 'Step 9. Fix failing checks, bounded' },
    { title: 'Review', detail: 'Step 10. Three reviewers and a skeptic who verifies their findings' },
    { title: 'Fix', detail: 'Step 11. Address confirmed findings, then restart at step 8' },
    { title: 'Document', detail: 'Step 12. Write the rundown into CLAUDE.md and the pull request text' },
    { title: 'Commit', detail: 'Step 13. One commit of the verified work' },
    { title: 'Ship', detail: 'Step 14. Push the branch and open a pull request' }
  ]
}

// -----------------------------------------------------------------------------
// Pure helpers. No Date, no Math.random, no I/O: the Workflow sandbox bans them
// because they would break resume.
// -----------------------------------------------------------------------------
const VERSION = '1.0.0'
const MIN_PLAN_SCORE = 7          // a winning plan below this mean triggers a refinement round
const MIN_BUDGET_TOKENS = 25000   // stop cleanly when a token budget is set and nearly spent
const MAX_VERIFIED_FINDINGS = 12  // cap on findings sent to the skeptic per review round

const L = (...parts) => parts.flat(Infinity).filter(p => p !== false && p !== null && p !== undefined).join('\n')
const J = (x) => JSON.stringify(x, null, 2)
const bullets = (xs, prefix) => (xs || []).map(x => (prefix || '- ') + x)
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const uniq = (xs) => [...new Set(xs)]
const msg = (e) => String((e && e.message) || e)
const lim = (v, dflt, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : dflt)
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '') || 'change'
const isFatal = (e) => !!e && (e.name === 'WorkflowBudgetExceededError' || e.name === 'WorkflowAgentCapError')
const sameSha = (a, b) => !!a && !!b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a))

// JSON Schema builders
const str = { type: 'string' }
const bool = { type: 'boolean' }
const int = { type: 'integer' }
const strs = { type: 'array', items: str }
const oneOf = (...values) => ({ type: 'string', enum: values })
const arrOf = (items) => ({ type: 'array', items })
const obj = (properties, required) => {
  const r = required || Object.keys(properties)
  const o = { type: 'object', properties }
  if (r.length > 0) o.required = r   // an empty required array is invalid in strict draft-04 validators
  return o
}

// -----------------------------------------------------------------------------
// Arguments
// -----------------------------------------------------------------------------
const A = args && typeof args === 'object' ? args : {}
const idea = String(A.idea === undefined || A.idea === null ? '' : A.idea).trim()
const slug = A.slug ? String(A.slug) : slugify(idea)
const runDir = A.runDir ? String(A.runDir) : '.claude/runs/' + slug

const git = {
  isRepo: A.git ? A.git.isRepo !== false : true,
  baseBranch: (A.git && A.git.baseBranch) || 'main',
  remote: A.git ? (A.git.remote === undefined ? 'origin' : A.git.remote) : 'origin'
}

const opts = {
  gatePlan: A.gatePlan === true,
  stopBeforeShip: A.stopBeforeShip === true,
  claudeMd: A.claudeMd !== false,
  specialists: A.specialists === undefined || A.specialists === null ? 'auto' : A.specialists
}

const lm = A.limits || {}
const limits = {
  totalRestarts: lim(lm.totalRestarts, 6, 0, 50),
  build: lim(lm.build, 3, 1, 10),
  debug: lim(lm.debug, 3, 1, 10),
  review: lim(lm.review, 3, 1, 10),
  test: lim(lm.test, 3, 1, 10),
  planRounds: lim(lm.planRounds, 3, 1, 10)
}

// Thinking-heavy roles inherit the session model; mechanical git work uses sonnet.
const MODELS = Object.assign({
  analyse: 'inherit', propose: 'inherit', plan: 'inherit', judge: 'inherit',
  build: 'inherit', specialist: 'inherit', test: 'inherit', debug: 'inherit',
  review: 'inherit', verify: 'inherit', docs: 'sonnet', git: 'sonnet'
}, A.models || {})

// -----------------------------------------------------------------------------
// Step bookkeeping, honest accounting and early exits
// -----------------------------------------------------------------------------
const PHASE = {
  1: 'Analyse', 2: 'Propose', 3: 'Plan', 4: 'Choose', 5: 'Branch', 6: 'Build', 7: 'Specialists',
  8: 'Test', 9: 'Debug', 10: 'Review', 11: 'Fix', 12: 'Document', 13: 'Commit', 14: 'Ship'
}

const S = {
  step: 0, restarts: 0, branch: null, baseSha: '', chosen: null, build: null,
  specialists: [], testRuns: [], lastTest: null, debugs: [], reviews: [], reviewSummary: null,
  caveats: [], commit: null, claudeMd: null
}
const degraded = []
let feedback = []

const stop = (status, reason, step, extra) => { throw { __stop: true, status, reason, step, extra: extra || {} } }

const finish = (status, extra) => Object.assign({
  status,
  branch: S.branch,
  base: git.baseBranch,
  artefacts: runDir,
  partial: S.restarts > 0,
  total_restarts: S.restarts,
  degraded: degraded.slice(),
  caveats: S.caveats.slice(),
  version: VERSION
}, extra || {})

const checkBudget = () => {
  if (budget && budget.total && budget.remaining() < MIN_BUDGET_TOKENS) {
    stop('escalated', 'The token budget is nearly used up, so the run stopped cleanly instead of starting another step.', S.step)
  }
}

const enter = (n) => { S.step = n; phase(PHASE[n]); checkBudget() }

const bumpRestart = (why, step) => {
  S.restarts += 1
  log('Restart ' + S.restarts + ' of ' + limits.totalRestarts + ': ' + why)
  if (S.restarts > limits.totalRestarts) {
    stop('escalated', 'The restart budget of ' + limits.totalRestarts + ' was used up. Last restart: ' + why, step)
  }
}

// One agent call that never throws for an ordinary agent failure. A dead agent is
// recorded in `degraded` and returns null, so callers decide what that means.
const ask = async (label, prompt, o) => {
  const { retries, ...agentOpts } = o || {}
  const attempts = (retries || 0) + 1
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const r = await agent(prompt, Object.assign({ label }, agentOpts))
      if (r !== null && r !== undefined) return r
      degraded.push(label + ': the agent returned no result' + (attempt < attempts ? ', retrying' : ''))
    } catch (e) {
      if (isFatal(e)) throw e
      degraded.push(label + ': the agent failed with "' + msg(e) + '"' + (attempt < attempts ? ', retrying' : ''))
    }
  }
  return null
}

const opt = (n, model, schema, extra) => Object.assign({ phase: PHASE[n], model, schema }, extra || {})

// -----------------------------------------------------------------------------
// Shared prompt blocks
// -----------------------------------------------------------------------------
const COMMON = L(
  'You are one stage of the /implement pipeline and run as a non-interactive subagent.',
  '- Never ask the user a question. Take the most conservative reasonable choice and record it in your output.',
  '- Work in the current repository and follow its CLAUDE.md conventions and existing code style.',
  '- Be honest. If you did not run something, say so. Never claim a check passed unless you ran it and saw it pass.',
  '- Never use destructive git commands such as reset --hard, clean -f, push --force or branch -D. Never bypass hooks with --no-verify. Never print or commit secrets.',
  '- Stay inside the repository. Do not touch files outside it.'
)

const READ_ONLY = 'READ-ONLY STAGE: do not create, modify or delete any file in the repository. The only file you may write is your own artefact under ' + runDir + '.'

const artefactLine = (file) => 'Write a short markdown write-up of what you did and decided to ' + runDir + '/' + file + ' (create the directory if needed), then return the structured result. Keep the structured fields concise.'

const skillBlock = (skills, rubric, readOnly) => L(
  'SPECIALIST SKILLS. Try these installed skills, in this order, through the Skill tool: ' + skills.join(', ') + '.',
  '- A name matches with or without a plugin prefix: "senior-backend" also matches "engineering-skills:senior-backend".',
  '- Invoke the first one or two that exist and fit this change. Point them at the files this run changed, not at the whole repository.',
  '- Skills may expect an interactive user. Answer for yourself with the conservative choice.',
  readOnly && '- Use skills for analysis only in this stage. Do not let them edit files.',
  '- If the Skill tool is unavailable or none of them exist, apply the built-in rubric below instead and report fallback_used=true.',
  '- Report which skills you tried (skills_attempted) and which one you actually used (skill_used, empty string if none).',
  'Built-in rubric:',
  bullets(rubric, '  * ')
)

const SKILL_FIELDS = { skills_attempted: strs, skill_used: str, fallback_used: bool }

const fbBlock = () => (feedback.length
  ? L('Feedback collected so far. Address it where it applies:', feedback.map(f => '- [' + f.source + ', step ' + f.step + '] ' + f.text))
  : false)

const changesNote = () => (git.isRepo
  ? 'Find the changes of this run with git status --porcelain (new files are untracked) and git diff ' + git.baseBranch + '. Nothing is committed until step 13.'
  : 'This directory is not a git repository. The files changed by the build step are: ' + J((S.build && S.build.files_changed) || []))

const compactProblem = (p) => ({
  title: p.title, summary: p.summary, goals: p.goals, non_goals: p.non_goals,
  acceptance_criteria: p.acceptance_criteria, assumptions: p.assumptions, environment: p.environment
})
const problemBlock = (p) => L('THE PROBLEM:', J(compactProblem(p)))

// -----------------------------------------------------------------------------
// The registry. Everything the pipeline delegates to other skills lives here.
// To add a specialist, add one entry to SPECIALISTS. Skill names are bare names
// and match with or without a plugin prefix. If no listed skill is installed the
// agent applies the built-in rubric, so a missing skill never breaks a run.
// Entries run in this order. Simplify runs last on purpose.
// -----------------------------------------------------------------------------
const SPECIALISTS = [
  {
    key: 'ui-ux', title: 'UI and UX', touch: 'ui', always: false,
    paths: /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html|htm)$|(^|\/)(components|pages|views|templates|styles|ui)\//i,
    goal: 'Improve what the user sees and does: visual hierarchy, consistency with the existing design system, interaction states, responsiveness, accessibility and microcopy.',
    skills: ['frontend-design', 'senior-frontend', 'ui-design-system', 'ux-researcher-designer', 'a11y-audit'],
    rubric: [
      'Match the existing design system. Reuse components, tokens, spacing and typography. Do not invent a new visual language.',
      'Give every interactive element all its states: default, hover, focus-visible, active, disabled, loading, empty, error and success.',
      'One clear primary action per view. Clear labels, sensible defaults. Destructive actions are confirmed or undoable.',
      'Accessibility: semantic elements, keyboard operable, visible focus, labelled inputs, text contrast of at least 4.5 to 1, no meaning carried by colour alone, alt text, respect reduced motion.',
      'Works at phone width without horizontal scrolling. Comfortable touch targets of about 44 px.',
      'Microcopy is specific and plain. Errors say what happened and how to recover.',
      'For a CLI or TUI: useful --help, meaningful exit codes, readable errors, no noisy output.'
    ]
  },
  {
    key: 'backend', title: 'Backend', touch: 'backend', always: false,
    paths: /(^|\/)(api|routes|controllers|handlers|services|server|backend|middleware|workers|jobs)\//i,
    goal: 'Improve server-side quality: input validation, error handling, API shape, data access, concurrency, idempotency and observability.',
    skills: ['senior-backend', 'api-design-reviewer', 'observability-designer'],
    rubric: [
      'Validate and normalise all external input at the boundary and reject early with precise errors.',
      'Handle errors consistently: nothing swallowed, correct status codes, no internal details leaked to callers.',
      'Side effects are idempotent or safely retryable. Every outbound call has a timeout.',
      'Data access: avoid N+1 queries, use transactions where several writes must succeed together, use parameterised queries, add indexes for new query patterns.',
      'API shape: consistent naming, pagination for lists, backwards-compatible changes, documented contract.',
      'Structured logs at boundaries with correlation ids. No personal data or secrets in logs.',
      'Look for races on shared state and for resources that are not released.',
      'Configuration comes from the environment, never hard-coded.'
    ]
  },
  {
    key: 'data', title: 'Data and migrations', touch: 'data', always: false,
    paths: /\.sql$|(^|\/)(migrations?|prisma|alembic|schema|seeds?)\//i,
    goal: 'Make schema and data changes safe: migrations, constraints, indexes, types and backfills.',
    skills: ['database-designer', 'database-schema-designer', 'sql-database-assistant', 'migration-architect'],
    rubric: [
      'Migrations are safe to run on a live system: additive first, no long table locks, reversible where practical.',
      'Constraints, nullability, defaults and types are deliberate. Foreign keys and unique constraints exist where the domain needs them.',
      'Indexes match the new query patterns and no redundant ones are added.',
      'Backfills run in batches and can be resumed.',
      'Personal data is minimised and marked. Seed data does not live in migrations.'
    ]
  },
  {
    key: 'performance', title: 'Performance', touch: 'performance', always: false,
    paths: null,
    goal: 'Remove clear performance problems this change introduces. Do not micro-optimise.',
    skills: ['performance-profiler'],
    rubric: [
      'Change only what has evidence or a clear complexity problem, such as an accidental O(n squared), repeated I/O in a loop or an N+1 query.',
      'Avoid unbounded memory growth, unnecessary copies and work done on every call that could be done once.',
      'Caches have an invalidation story. Do not add a cache without one.',
      'For front ends, watch bundle size, render cost and layout shift.'
    ]
  },
  {
    key: 'devops', title: 'DevOps and delivery', touch: 'devops', always: false,
    paths: /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|\.github\/workflows\/[^/]+|\.gitlab-ci\.ya?ml|Jenkinsfile|helm|charts|k8s|kubernetes|terraform)(\/|$)|\.tf$/i,
    goal: 'Make build, packaging and pipeline changes safe and reproducible.',
    skills: ['senior-devops', 'docker-development', 'ci-cd-pipeline-builder', 'terraform-patterns', 'helm-chart-builder'],
    rubric: [
      'Dockerfiles: pinned base images, multi-stage builds, non-root user, a .dockerignore, no secrets in layers.',
      'CI: least-privilege tokens, pinned third-party actions, caching, fail fast.',
      'Infrastructure as code is idempotent and holds no credentials.',
      'Health checks exist. Configuration comes from the environment.'
    ]
  },
  {
    key: 'security', title: 'Security', touch: 'security_sensitive', always: true,
    paths: /(^|\/)(auth|security|crypto|login|session|permissions?|secrets?)[^/]*(\/|\.|$)|\.env/i,
    goal: 'Find and fix security problems introduced by this change.',
    skills: ['security-review', 'security-guidance', 'senior-security', 'ai-security', 'dependency-auditor', 'env-secrets-manager'],
    rubric: [
      'Injection of every kind: SQL, command, template, path traversal, header. Use parameterised or escaped forms.',
      'Every new entry point authenticates and authorises, including object-level checks so one user cannot reach another user data.',
      'No secrets in code, logs, error messages or version control.',
      'Output encoding against XSS. CSRF protection for state-changing browser requests. SSRF protection where the server fetches user-supplied URLs.',
      'File uploads and deserialisation of untrusted data are constrained.',
      'Cryptography uses vetted libraries and strong defaults, never a home-made scheme.',
      'New dependencies are justified, pinned and from a trusted source.',
      'Rate limiting on expensive or abusable endpoints. Security events are logged.',
      'For LLM features: treat model input and output as untrusted, limit tool permissions, guard against prompt injection.'
    ]
  },
  {
    key: 'simplify', title: 'Simplicity', touch: 'simplicity', always: true,
    paths: null,
    goal: 'Make the code of this change simpler without changing behaviour. This pass runs last on purpose.',
    skills: ['simplify', 'karpathy-check', 'karpathy-coder'],
    rubric: [
      'Delete speculative abstraction, unused options and dead code that nobody asked for.',
      'Reuse helpers that already exist instead of re-implementing them. Prefer the standard library and existing dependencies.',
      'Flatten nesting with early returns. Keep functions small and single-purpose. Choose names that make comments unnecessary.',
      'Prefer the smaller diff. Avoid cleverness.',
      'Behaviour must stay identical and the tests must stay green. Never remove validation, authorisation or error handling in the name of simplicity.'
    ]
  }
]

// Skills consulted by the core stages. Same matching rules as above.
const STAGE_SKILLS = {
  test: {
    skills: ['tdd-guide', 'senior-qa', 'api-test-suite-builder'],
    rubric: [
      'Test behaviour and acceptance criteria, not implementation details.',
      'Cover the happy path, the boundaries and the failure paths of the new code.',
      'Follow the existing test layout, naming and helpers. Keep tests fast and deterministic.'
    ]
  },
  debug: {
    skills: ['focused-fix'],
    rubric: [
      'Reproduce first. Form one hypothesis at a time and test it.',
      'Fix the root cause with the smallest change. Do not weaken or delete a test unless the test itself is wrong.'
    ]
  }
}

const REVIEW_LENSES = [
  {
    key: 'correctness', title: 'Correctness and plan conformance',
    focus: 'Does the change do what the plan and the acceptance criteria require? Look for logic errors, unhandled edge cases, wrong assumptions about existing code, broken callers, regressions and deviations from the plan.',
    skills: ['code-reviewer', 'code-review', 'pr-review-expert'],
    rubric: ['Trace each acceptance criterion to code and to a test.', 'Read the callers of everything that changed.', 'Look for off-by-one, null, empty and concurrency cases.']
  },
  {
    key: 'maintainability', title: 'Simplicity, maintainability and conventions',
    focus: 'Is the change as simple as it can be and consistent with the codebase? Look for needless abstraction, duplication, unclear names, inconsistent style, missing or stale documentation and unrelated edits.',
    skills: ['code-reviewer', 'karpathy-check'],
    rubric: ['Compare with neighbouring code for conventions.', 'Flag unrelated changes in the diff.', 'Flag public behaviour that is undocumented.']
  },
  {
    key: 'risk', title: 'Security, failure modes and test adequacy',
    focus: 'What could go wrong in production, and would the tests notice? Look for security problems, unsafe defaults, missing error handling, data loss, tests that cannot fail and untested risky paths.',
    skills: ['adversarial-reviewer', 'security-review', 'security-guidance'],
    rubric: ['Try to break the change with hostile input.', 'Check that each test could actually fail.', 'List behaviour that no test covers.']
  }
]

const STANCES = [
  { key: 'minimal', text: 'MINIMAL CHANGE. The smallest diff that fully satisfies the goals. Reuse what exists. Prefer the boring option.' },
  { key: 'idiomatic', text: 'IDIOMATIC. The approach that best matches this codebase: its architecture, patterns and conventions.' },
  { key: 'robust', text: 'ROBUST. The approach that copes best with edge cases, failure and future change, but with no speculative generality.' }
]

const JUDGE_LENSES = [
  { key: 'risk', text: 'CORRECTNESS AND RISK. Will it meet every acceptance criterion, and how likely is it to go wrong?' },
  { key: 'simplicity', text: 'SIMPLICITY AND MAINTAINABILITY. How small, clear and easy to change is it?' },
  { key: 'fit', text: 'FIT AND EFFORT. How well does it match the codebase, and how much work is it for the value delivered?' }
]

// -----------------------------------------------------------------------------
// Schemas
// -----------------------------------------------------------------------------
const PROBLEM_SCHEMA = obj({
  title: str, summary: str, goals: strs, non_goals: strs, acceptance_criteria: strs, assumptions: strs,
  open_questions: arrOf(obj({ question: str, why_it_matters: str, scope_changing: bool, default_assumption: str }, ['question', 'scope_changing'])),
  needs_human: bool,
  risk_level: oneOf('low', 'medium', 'high'),
  environment: obj({
    is_git_repo: bool, stack: strs, test_command: str, lint_command: str, build_command: str,
    conventions: strs, claude_md_path: str, notes: str
  }, ['stack', 'test_command'])
}, ['title', 'summary', 'goals', 'acceptance_criteria', 'assumptions', 'open_questions', 'needs_human', 'environment'])

const CANDIDATE_SCHEMA = obj({
  name: str, summary: str, approach: str, pros: strs, cons: strs, risks: strs,
  effort: oneOf('small', 'medium', 'large'), files: strs
}, ['name', 'summary', 'approach', 'pros', 'cons'])

const PLAN_SCHEMA = obj({
  title: str,
  steps: arrOf(obj({ n: int, description: str, files: strs }, ['n', 'description'])),
  files: arrOf(obj({ path: str, action: oneOf('create', 'modify', 'delete'), purpose: str }, ['path', 'action'])),
  tests: arrOf(obj({ description: str, kind: str }, ['description'])),
  risks: arrOf(obj({ risk: str, mitigation: str }, ['risk'])),
  acceptance_mapping: arrOf(obj({ criterion: str, how_met: str })),
  rollback: str
}, ['title', 'steps', 'files', 'tests', 'acceptance_mapping'])

const JUDGE_SCHEMA = obj({
  scores: arrOf(obj({ plan_id: int, score: int, strengths: strs, weaknesses: strs, blockers: strs }, ['plan_id', 'score'])),
  preferred_plan_id: int
}, ['scores'])

const FINAL_PLAN_SCHEMA = obj({
  plan: PLAN_SCHEMA,
  rationale: str,
  rejected: arrOf(obj({ name: str, reason: str })),
  feedback_items: strs
}, ['plan', 'rationale'])

const BRANCH_SCHEMA = obj({ created: bool, branch: str, base_sha: str, reason: str }, ['created', 'branch'])

const BUILD_SCHEMA = obj({
  complete: bool,
  files_changed: strs,
  tests_added: strs,
  touches: obj({
    ui: bool, backend: bool, data: bool, performance: bool, devops: bool, security_sensitive: bool, docs_only: bool
  }, []),
  deviations_from_plan: strs,
  blockers: strs,
  notes: str
}, ['complete', 'files_changed'])

const SPECIALIST_SCHEMA = obj(Object.assign({
  changed: bool,
  files_changed: strs,
  applied: arrOf(obj({ file: str, change: str, why: str }, ['change'])),
  declined: arrOf(obj({ idea: str, why: str }, ['idea'])),
  checks_run: arrOf(obj({ command: str, result: str }, ['command'])),
  summary: str
}, SKILL_FIELDS), ['changed', 'summary', 'skill_used', 'fallback_used'])

const TEST_SCHEMA = obj(Object.assign({
  applicable: bool,
  not_applicable_reason: str,
  commands_run: arrOf(obj({ command: str, exit_code: int, summary: str }, ['command', 'exit_code'])),
  tests_added: strs,
  passed: bool,
  failures: arrOf(obj({ name: str, file: str, message: str }, ['message'])),
  confidence: obj({ level: oneOf('high', 'medium', 'low', 'none'), verified: strs, not_verified: strs })
}, SKILL_FIELDS), ['applicable', 'passed', 'commands_run', 'failures', 'confidence'])

const DEBUG_SCHEMA = obj(Object.assign({
  fixed: bool, root_cause: str, fix_summary: str, files_changed: strs
}, SKILL_FIELDS), ['fixed', 'root_cause', 'fix_summary'])

const REVIEW_SCHEMA = obj(Object.assign({
  verdict: oneOf('pass', 'fix', 'abort'),
  abort_reason: str,
  findings: arrOf(obj({
    severity: oneOf('blocker', 'major', 'minor', 'nit'), file: str, line: int, title: str, detail: str, suggested_fix: str
  }, ['severity', 'title', 'detail']))
}, SKILL_FIELDS), ['verdict', 'findings'])

const VERIFY_SCHEMA = obj({
  results: arrOf(obj({ id: str, confirmed: bool, reason: str })),
  abort_confirmed: bool,
  abort_reason: str
}, ['results'])

const DOCS_SCHEMA = obj({ claude_md_path: str, claude_md_updated: bool, pr_body_path: str, notes: str }, ['claude_md_updated'])

const COMMIT_SCHEMA = obj({ committed: bool, sha: str, message: str, files_committed: int, error: str }, ['committed', 'sha'])

const SHIP_SCHEMA = obj({
  pushed: bool, push_error: str, local_sha: str, remote_sha: str,
  pr_created: bool, pr_url: str, pr_existing: bool, compare_url: str, fallback_command: str, notes: str
}, ['pushed', 'local_sha', 'remote_sha', 'pr_created'])

// -----------------------------------------------------------------------------
// Specialist selection
// -----------------------------------------------------------------------------
const parseSpecialists = (v) => {
  if (v === 'auto') return { mode: 'auto', keys: [] }
  if (v === 'none' || (Array.isArray(v) && v.length === 0)) return { mode: 'none', keys: [] }
  const keys = (Array.isArray(v) ? v : String(v).split(',')).map(s => String(s).trim().toLowerCase()).filter(Boolean)
  return { mode: keys.length ? 'only' : 'auto', keys }
}

const detectTouches = (build) => {
  const t = Object.assign({ ui: false, backend: false, data: false, performance: false, devops: false, security_sensitive: false, docs_only: false }, build.touches || {})
  const files = build.files_changed || []
  for (const f of files) {
    for (const s of SPECIALISTS) {
      if (s.paths && s.paths.test(f)) t[s.touch] = true
    }
  }
  if (files.length > 0 && files.every(f => /\.(md|mdx|txt|rst)$/i.test(f))) t.docs_only = true
  return t
}

const selectSpecialists = (build) => {
  const o = parseSpecialists(opts.specialists)
  if (o.mode === 'none') return []
  if (o.mode === 'only') {
    const known = SPECIALISTS.filter(s => o.keys.includes(s.key))
    const unknown = o.keys.filter(k => !SPECIALISTS.some(s => s.key === k))
    if (unknown.length) S.caveats.push('Unknown specialist key(s) ignored: ' + unknown.join(', ') + '. Known keys: ' + SPECIALISTS.map(s => s.key).join(', ') + '.')
    return known
  }
  const t = detectTouches(build)
  return SPECIALISTS.filter(s => (s.always && !t.docs_only) || t[s.touch] === true)
}

// -----------------------------------------------------------------------------
// Prompts
// -----------------------------------------------------------------------------
const analysePrompt = () => L(
  COMMON, '', READ_ONLY, '',
  'STEP 1 of 14 - ANALYSE THE IDEA.',
  '',
  'The idea, verbatim from the user:',
  '"""', idea, '"""',
  '',
  'Explore this repository, or the working directory if it is not a git repository: the structure, the stack, existing code related to the idea, how tests, lint and build run, and the conventions in CLAUDE.md and in recent commits. Then:',
  '1. Restate the idea as a precise problem: title, summary, goals, non-goals and testable acceptance criteria.',
  '2. List the assumptions you are making. Prefer a reasonable assumption over a question every time.',
  '3. List open questions. Set scope_changing=true ONLY when different answers would produce materially different deliverables AND no reasonable default exists. Give a default_assumption wherever one exists.',
  '4. Set needs_human=true only if at least one question is scope_changing with no workable default. When in doubt set it to false and proceed on your assumptions.',
  '5. Record the environment: whether this is a git repository, the stack, the exact test, lint and build commands that work here (empty string when none exist), conventions worth following, and the path of the project CLAUDE.md if there is one.',
  '6. Rate the risk of the change: low, medium or high.',
  artefactLine('01-analysis.md')
)

const proposePrompt = (problem, stance) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 2 of 14 - PROPOSE A SOLUTION.',
  'You are one of three independent proposers. Your stance: ' + stance.text,
  '',
  problemBlock(problem),
  '',
  'Propose ONE concrete solution that follows your stance. Do not hedge between alternatives. Name the files it touches, using real paths from this repository where they exist. List pros, cons and risks and estimate the effort.',
  artefactLine('02-candidate-' + stance.key + '.md')
)

const planPrompt = (problem, candidate, notes) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 3 of 14 - PLAN ONE CANDIDATE.',
  problemBlock(problem),
  '',
  'Candidate to plan:',
  J(candidate),
  notes && notes.length ? L('', 'This plan was judged and needs improvement. Address every point:', bullets(notes)) : false,
  '',
  'Write an implementation plan that an engineer could follow without further questions: ordered steps, the exact files to create, modify or delete with their purpose, the tests to add, risks with mitigations, how each acceptance criterion is met, and how to roll back. Check real file paths against the repository.',
  artefactLine('03-plan-' + candidate.index + '.md')
)

const judgePrompt = (problem, lens, plans, round) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 4 of 14 - JUDGE THE PLANS (round ' + round + ').',
  'Your lens: ' + lens.text,
  '',
  problemBlock(problem),
  '',
  'Plans. plan_id identifies each one:',
  J(plans.map(p => ({ plan_id: p.index, name: p.name, stance: p.stance, plan: p.plan }))),
  '',
  'Score EVERY plan from 1 (unacceptable) to 10 (excellent) through your lens only. Be discriminating: give equal scores only when the plans really are equal. List strengths and weaknesses. List blockers only for defects that make a plan unacceptable: it would not meet the acceptance criteria, is unsafe, or contradicts the codebase. Check claims against the actual repository before you score.',
  artefactLine('04-judge-r' + round + '-' + lens.key + '.md')
)

const finalPlanPrompt = (problem, win, others, notes) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 4 of 14 - FINALISE THE WINNING PLAN.',
  problemBlock(problem),
  '',
  'The winning plan (mean judge score ' + win.mean.toFixed(1) + ' out of 10):',
  J(win.plan),
  '',
  'Judge feedback on it:',
  J(notes),
  '',
  'The other candidates were: ' + (others.map(o => o.name).join('; ') || 'none') + '.',
  '',
  'Produce the final plan. Stay faithful to the winner and fold in the non-blocking feedback. Write the rationale as one or two plain sentences: what will be built and why this approach beat the others. List the rejected alternatives with a one-line reason each. List feedback_items for anything the builder must keep in mind.',
  artefactLine('04-chosen-plan.md')
)

const branchPrompt = () => L(
  COMMON, '',
  'STEP 5 of 14 - CREATE THE BRANCH.',
  'Base branch: ' + git.baseBranch + '. Wanted branch name: implement/' + slug + '.',
  '1. Run git status --porcelain. It must be empty. The run directory ' + runDir + ' is excluded locally and will not show. If it is not empty, change NOTHING and return created=false with the reason.',
  '2. Make sure you are on ' + git.baseBranch + ' (git switch ' + git.baseBranch + '). Do not pull, reset or rebase.',
  '3. Create the branch with git switch -c implement/' + slug + '. If that name already exists use implement/' + slug + '-2, then -3, and so on.',
  '4. Report the final branch name and the full SHA of the base commit.'
)

const buildPrompt = (problem, chosen, mode, findings, blockers) => L(
  COMMON, '',
  mode === 'fix' ? 'STEP 11 of 14 - ADDRESS REVIEW FINDINGS.' : 'STEP 6 of 14 - BUILD.',
  problemBlock(problem),
  '',
  mode === 'fix'
    ? L('Fix EXACTLY these confirmed review findings. Do not make other changes.', J(findings))
    : L('Implement this plan. It was chosen because: ' + chosen.rationale, J(chosen.plan)),
  blockers && blockers.length ? L('', 'A previous attempt could not finish because:', bullets(blockers), 'Resolve these first.') : false,
  '',
  fbBlock(),
  '',
  'Rules:',
  '- Implement fully, in small coherent edits, following the existing conventions. No scope growth, no unrelated refactors, no speculative features.',
  mode === 'fix' ? false : '- Add the tests the plan lists, using the project test framework, alongside the code.',
  '- Keep the project compiling. Run the fastest relevant check (build, type-check or the new tests) before you finish.',
  '- Do NOT commit, stash, switch branches or push. The pipeline commits later.',
  '- Record any deviation from the plan in deviations_from_plan. If you cannot finish, set complete=false and say what blocks you in blockers.',
  '- Say which areas the change touches (UI, backend, data and so on) so the right specialist passes run.',
  mode === 'fix' ? false : changesNote(),
  artefactLine(mode === 'fix' ? '11-fix-' + S.restarts + '.md' : '06-build.md')
)

const specialistPrompt = (problem, chosen, spec) => L(
  COMMON, '',
  'STEP 7 of 14 - SPECIALIST PASS: ' + spec.title.toUpperCase() + '.',
  'Goal: ' + spec.goal,
  '',
  problemBlock(problem),
  'The chosen approach: ' + chosen.rationale,
  '',
  changesNote(),
  '',
  skillBlock(spec.skills, spec.rubric, false),
  '',
  'Rules for this pass:',
  '- Scope: only code changed by this run, plus the minimum surrounding code needed. Do not refactor untouched code.',
  '- No new features, no scope growth, no public API changes unless you are fixing a defect.',
  '- Doing nothing is a valid outcome. Change only what you can justify and list what you chose not to change in declined.',
  '- After editing, run the fastest relevant check (lint, type-check or unit tests of the touched files) when the project has one, and list it in checks_run.',
  '- Do NOT commit, stash, switch branches or push.',
  artefactLine('07-' + spec.key + '.md')
)

const testPrompt = (problem, rerun, note) => L(
  COMMON, '',
  'STEP 8 of 14 - TEST' + (rerun ? ' (re-run after a fix)' : '') + '.',
  problemBlock(problem),
  '',
  changesNote(),
  '',
  rerun ? false : skillBlock(STAGE_SKILLS.test.skills, STAGE_SKILLS.test.rubric, false),
  '',
  rerun
    ? 'Do not write new tests. Re-run the full verification and report the new result.'
    : 'First write the tests that are still missing for acceptance criteria that no test covers yet, following the project conventions. Then run the verification.',
  'Verification means the test suite plus lint, type-check and build commands where they exist. Run them for real and record every command with its exit code.',
  'Set applicable=false ONLY when nothing can sensibly be executed, for example a docs-only change or a project with no runnable checks, and then give not_applicable_reason.',
  'confidence.level is high, medium, low or none. confidence.verified lists what you actually saw pass. confidence.not_verified lists what you could not or did not verify, such as manual UI behaviour or integrations.',
  'Do NOT commit.',
  note || false,
  artefactLine('08-test-' + S.testRuns.length + '.md')
)

const debugPrompt = (problem, test, cycle, n) => L(
  COMMON, '',
  'STEP 9 of 14 - DEBUG (attempt ' + n + ' of ' + limits.debug + ').',
  problemBlock(problem),
  '',
  'These checks fail:',
  J(test.failures),
  'Commands that ran:',
  J(test.commands_run),
  S.debugs.length ? L('', 'Earlier debug attempts in this run:', J(S.debugs.map(d => ({ root_cause: d.root_cause, fix_summary: d.fix_summary })))) : false,
  '',
  skillBlock(STAGE_SKILLS.debug.skills, STAGE_SKILLS.debug.rubric, false),
  '',
  'Method: reproduce, form a hypothesis, find the root cause, fix the cause rather than the symptom. Never weaken or delete a test to make it pass unless the test itself is wrong, and then say so. Keep the change minimal. Do NOT commit.',
  'Write a debug log: hypotheses tried, evidence, the root cause and the fix.',
  artefactLine('09-debug-' + cycle + '-' + n + '.md')
)

const reviewPrompt = (problem, chosen, lens, round) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 10 of 14 - REVIEW (round ' + round + ') THROUGH THE LENS: ' + lens.title.toUpperCase() + '.',
  lens.focus,
  '',
  problemBlock(problem),
  'The chosen approach: ' + chosen.rationale,
  '',
  changesNote(),
  '',
  skillBlock(lens.skills, lens.rubric, true),
  '',
  'Report findings with a severity: blocker (must not ship), major (should be fixed before shipping), minor, or nit. Cite file and line. Only report what you verified in the code. Do not pad the list: no findings is a fine result.',
  'Verdict: pass when there is nothing at major or above, fix when there is, abort only when the change is fundamentally wrong or unsafe and fixing it would need a new plan. Give abort_reason with abort.',
  artefactLine('10-review-r' + round + '-' + lens.key + '.md')
)

const verifyPrompt = (findings, abortClaims, round) => L(
  COMMON, '', READ_ONLY, '',
  'STEP 10 of 14 - SKEPTIC (round ' + round + ').',
  'Reviewers reported the findings below. Your job is to try to REFUTE each one by reading the code, running the code or tests, and checking the claim. A finding is confirmed only if you could not refute it.',
  '',
  J(findings),
  abortClaims.length ? L('', 'Reviewers also asked to ABORT the run:', J(abortClaims), 'Set abort_confirmed=true only if the change really is fundamentally wrong or unsafe.') : false,
  '',
  'Return one result per finding id.',
  artefactLine('10-verify-r' + round + '.md')
)

const claudeMdRules = () => L(
  'CLAUDE.md RULES',
  '- Target file: CLAUDE.md at the repository root. If only .claude/CLAUDE.md exists, use that. If neither exists, create CLAUDE.md at the repository root with a one-line title.',
  '- Never delete, reorder or rewrite existing content. Touch only the managed block described here.',
  '- Everything goes under a level-2 heading "## /implement run log". Create it at the end of the file when it is missing.',
  '- Your entry is wrapped in exactly these two marker lines and nothing else is edited:',
  '  <!-- implement:run:' + slug + ':start -->',
  '  <!-- implement:run:' + slug + ':end -->',
  '  If markers for this slug already exist, replace only what is between them. Otherwise append the entry at the end of the run log section.',
  '- The entry uses level-3 headings in this order:',
  '    1. "<title> (' + slug + ')" followed by one line with date, branch, base branch and base commit.',
  '    2. Request: the idea verbatim, as a quote.',
  '    3. What was built: two to four sentences.',
  '    4. Why this approach: the rationale and the rejected alternatives, one line each.',
  '    5. How it works: key components and data flow, and where a new reader should start.',
  '    6. Files: a table of path, change and purpose.',
  '    7. How to run and test: the exact commands that were run and their outcome.',
  '    8. Specialist passes: a table of concern, skill used, whether the built-in rubric was used instead, and the effect.',
  '    9. Verification: what was verified and what was NOT verified, including test confidence.',
  '    10. Review: rounds, blocking findings that were fixed, remaining minor notes.',
  '    11. Assumptions and open questions.',
  '    12. Honesty flags: restarts, lost or retried agents, caveats, tests not applicable. Write "None" when there are none.',
  '    13. Reproduce: the exact /implement invocation and flags, skill version, limits, model settings, the audit directory ' + runDir + ' and the base commit.',
  '- Style: terse, factual, present tense. Use tables for files and specialist passes. No marketing language, no emoji, no claim you cannot back from the ledger or from git. About 60 lines, never more than 120.',
  '- State failures, skipped steps and unverified areas plainly. A rundown that hides them is worse than none.'
)

const docsPrompt = (problem, ledgerObj) => L(
  COMMON, '',
  'STEP 12 of 14 - DOCUMENT THE RUN.',
  'Write the reproducibility rundown for this run. Use ONLY facts from the ledger below and from git' + (git.isRepo ? ' (git status, git diff --stat ' + git.baseBranch + ', git log)' : '') + '. If the ledger and git disagree, trust git and say so.',
  '',
  'LEDGER:',
  J(ledgerObj),
  '',
  opts.claudeMd ? claudeMdRules() : 'Do NOT create or edit CLAUDE.md in this run, because the user passed --no-claude-md.',
  '',
  'ALSO write the pull request description to ' + runDir + '/pr-body.md: a summary, what changed, how it was verified (honestly, including what was not), the specialist passes, review notes, and any honesty flags.' + (opts.claudeMd ? ' Point to the CLAUDE.md entry for the full rundown.' : ''),
  'Do NOT commit. Return the paths you wrote.'
)

const commitPrompt = (problem, chosen) => L(
  COMMON, '',
  'STEP 13 of 14 - COMMIT.',
  'Branch: ' + S.branch + '. Create exactly ONE commit of the verified work.',
  '1. Run git status --porcelain and read it. Everything listed should belong to this change, including CLAUDE.md if it was updated. The run directory ' + runDir + ' must not appear.',
  '2. Never commit secrets or junk: .env files, keys, certificates, credentials, build output, large binaries, editor files. Leave such files out and mention them in error.',
  '3. Stage with git add, then commit. Look at the last ten commit messages with git log and follow the repository style. Otherwise use a short imperative subject of at most 72 characters, a blank line, then a body saying what changed and why: ' + problem.title + '. ' + chosen.rationale,
  '4. Add any commit attribution line the user or project configuration asks for. Add none otherwise.',
  '5. Never use --no-verify. If a hook rewrites files, stage them and commit again. If a hook fails, fix the cause and retry up to twice, then report committed=false with the error.',
  '6. Report the FULL SHA from git rev-parse HEAD.'
)

const shipPrompt = (attempt) => L(
  COMMON, '',
  'STEP 14 of 14 - PUSH AND OPEN A PULL REQUEST (attempt ' + attempt + ').',
  'Branch ' + S.branch + ', base ' + git.baseBranch + ', remote ' + git.remote + '. Local commit: ' + (S.commit && S.commit.sha) + '.',
  attempt > 1 ? 'A previous attempt may have partly succeeded. Check what already exists before doing anything, and do only what is missing.' : false,
  '1. Confirm HEAD is on ' + S.branch + ' and the working tree is clean.',
  '2. Push with git push -u ' + git.remote + ' ' + S.branch + '. Never force-push and never push to ' + git.baseBranch + '. If the push is rejected, stop and report push_error.',
  '3. Verify the push: run git ls-remote --heads ' + git.remote + ' ' + S.branch + ' and report remote_sha, and report local_sha from git rev-parse HEAD. Both must be full 40-character SHAs.',
  '4. A pull request can be opened only if the remote is on GitHub, the gh CLI is installed and gh auth status succeeds. If any of that is missing, set pr_created=false and put the compare URL in compare_url and the gh command the user can run in fallback_command.',
  '5. If a pull request for this head branch already exists (gh pr list --head ' + S.branch + ' --json url), reuse it: pr_created=true, pr_existing=true.',
  '6. Otherwise open it: gh pr create --base ' + git.baseBranch + ' --head ' + S.branch + ' --title "<short title>" --body-file ' + runDir + '/pr-body.md. If that file is missing, write a concise honest description yourself. Add any attribution line the user or project configuration asks for.',
  '7. Report pr_url ONLY if gh printed it. Never guess a URL.'
)

// -----------------------------------------------------------------------------
// The ledger handed to the documentation agent
// -----------------------------------------------------------------------------
const ledger = (problem) => ({
  tool: 'implement skill ' + VERSION,
  idea,
  invocation: A.invocation || '/implement ' + idea,
  date: A.date || '',
  slug,
  flags: { gate_plan: opts.gatePlan, stop_before_ship: opts.stopBeforeShip, claude_md: opts.claudeMd, specialists: opts.specialists },
  limits,
  models: MODELS,
  git: { is_repo: git.isRepo, base_branch: git.baseBranch, remote: git.remote, branch: S.branch, base_sha: S.baseSha },
  problem: { title: problem.title, summary: problem.summary, goals: problem.goals, non_goals: problem.non_goals, acceptance_criteria: problem.acceptance_criteria, assumptions: problem.assumptions, open_questions: problem.open_questions },
  environment: problem.environment,
  chosen: S.chosen && { name: S.chosen.name, stance: S.chosen.stance, rationale: S.chosen.rationale, mean_score: S.chosen.mean_score, rejected: S.chosen.rejected },
  build: S.build && { files_changed: S.build.files_changed, tests_added: S.build.tests_added, deviations_from_plan: S.build.deviations_from_plan, notes: S.build.notes },
  specialists: S.specialists,
  tests: { runs: S.testRuns.length, debug_attempts: S.debugs.length, last: S.lastTest },
  debug: S.debugs.map(d => ({ root_cause: d.root_cause, fix_summary: d.fix_summary })),
  review: S.reviews,
  restarts: S.restarts,
  degraded: degraded.slice(),
  caveats: S.caveats.slice()
})

// -----------------------------------------------------------------------------
// Steps 1-4: understand and plan
// -----------------------------------------------------------------------------
const stepAnalyse = async () => {
  enter(1)
  const p = await ask('analyse', analysePrompt(), opt(1, MODELS.analyse, PROBLEM_SCHEMA, { retries: 1 }))
  if (!p) stop('escalated', 'The analysis agent failed twice, so the idea could not be analysed.', 1)
  p.open_questions = p.open_questions || []
  p.assumptions = p.assumptions || []
  const blocking = p.open_questions.filter(q => q.scope_changing === true)
  if (p.needs_human === true && blocking.length === 0) {
    S.caveats.push('The analysis asked for human input but listed no scope-changing question, so the run went on with its assumptions.')
    p.needs_human = false
  }
  return p
}

const stepPropose = async (problem) => {
  enter(2)
  const results = await parallel(STANCES.map(st => () =>
    ask('propose:' + st.key, proposePrompt(problem, st), opt(2, MODELS.propose, CANDIDATE_SCHEMA))))
  const candidates = results
    .map((c, i) => (c ? Object.assign({}, c, { stance: STANCES[i].key }) : null))
    .filter(Boolean)
    .map((c, i) => Object.assign({}, c, { index: i }))
  if (candidates.length === 0) stop('escalated', 'No candidate solution could be produced: every proposer failed.', 2)
  if (candidates.length < STANCES.length) S.caveats.push('Only ' + candidates.length + ' of ' + STANCES.length + ' candidate solutions were produced.')
  return candidates
}

const stepPlan = async (problem, candidates) => {
  enter(3)
  const results = await parallel(candidates.map(c => () =>
    ask('plan:' + c.index, planPrompt(problem, c, []), opt(3, MODELS.plan, PLAN_SCHEMA))))
  const plans = candidates
    .map((c, i) => (results[i] ? { index: c.index, name: c.name, stance: c.stance, plan: results[i] } : null))
    .filter(Boolean)
  if (plans.length === 0) stop('escalated', 'No plan could be produced: every planner failed.', 3)
  return plans
}

const judgeRound = async (problem, plans, round) => {
  const results = await parallel(JUDGE_LENSES.map(lens => () =>
    ask('judge:' + lens.key + ':' + round, judgePrompt(problem, lens, plans, round), opt(4, MODELS.judge, JUDGE_SCHEMA))))
  const judged = results.filter(Boolean)
  const table = plans.map(p => {
    const rows = []
    for (const j of judged) {
      for (const s of (j.scores || [])) {
        if (s.plan_id === p.index && s.score >= 1 && s.score <= 10) rows.push(s)
      }
    }
    return {
      index: p.index, name: p.name, stance: p.stance, plan: p.plan,
      mean: mean(rows.map(r => r.score)),
      scored_by: rows.length,
      strengths: uniq(rows.flatMap(r => r.strengths || [])),
      weaknesses: uniq(rows.flatMap(r => r.weaknesses || [])),
      blockers: uniq(rows.flatMap(r => r.blockers || []))
    }
  })
  // Highest mean wins. Ties go to the lower index, which is the smaller change.
  table.sort((a, b) => (b.mean - a.mean) || (a.index - b.index))
  return { table, judges: judged.length }
}

const stepChoose = async (problem, plansIn) => {
  enter(4)
  let plans = plansIn.slice()
  let ranking = null
  for (let round = 1; round <= limits.planRounds; round++) {
    ranking = await judgeRound(problem, plans, round)
    const top = ranking.table[0]
    if (ranking.judges === 0) break
    const good = top.mean >= MIN_PLAN_SCORE && top.blockers.length === 0
    if (good || round === limits.planRounds) break
    log('Round ' + round + ': best plan scored ' + top.mean.toFixed(1) + ', refining the top ' + Math.min(2, ranking.table.length) + '.')
    const refine = ranking.table.slice(0, 2)
    const redone = await parallel(refine.map(r => () => {
      const cand = { index: r.index, name: r.name, stance: r.stance }
      return ask('plan-refine:' + r.index + ':' + round, planPrompt(problem, cand, r.weaknesses.concat(r.blockers)), opt(3, MODELS.plan, PLAN_SCHEMA))
    }))
    plans = plans.map(p => {
      const k = refine.findIndex(r => r.index === p.index)
      return k >= 0 && redone[k] ? Object.assign({}, p, { plan: redone[k] }) : p
    })
  }

  if (ranking.judges === 0) {
    S.caveats.push('No judge returned a score, so the first plan was used unscored.')
    ranking.table = plans.map(p => Object.assign({ mean: 0, scored_by: 0, strengths: [], weaknesses: [], blockers: [] }, p))
  }
  const win = ranking.table[0]
  if (win.blockers.length > 0 && ranking.judges > 0) {
    stop('escalated', 'The best plan still has blocking defects after ' + limits.planRounds + ' round(s): ' + win.blockers.join('; '), 4)
  }
  if (ranking.judges > 0 && win.mean < MIN_PLAN_SCORE) {
    S.caveats.push('The chosen plan scored only ' + win.mean.toFixed(1) + ' out of 10 after ' + limits.planRounds + ' round(s).')
  }

  const others = ranking.table.slice(1)
  const fin = await ask('finalize-plan', finalPlanPrompt(problem, win, others, { strengths: win.strengths, weaknesses: win.weaknesses }), opt(4, MODELS.plan, FINAL_PLAN_SCHEMA, { retries: 1 }))
  let plan = win.plan
  let rationale = 'Chosen plan: ' + win.name + '.'
  let rejected = others.map(o => ({ name: o.name, reason: 'Scored ' + o.mean.toFixed(1) + ' against ' + win.mean.toFixed(1) + '.' }))
  const items = win.weaknesses.slice()
  if (fin) {
    plan = fin.plan
    rationale = fin.rationale
    rejected = fin.rejected || rejected
    for (const t of (fin.feedback_items || [])) items.push(t)
  } else {
    S.caveats.push('The plan could not be finalised, so the winning plan was used as scored, without the judge feedback folded in.')
  }

  return {
    chosen: {
      index: win.index, name: win.name, stance: win.stance, rationale, plan,
      mean_score: ranking.judges > 0 ? Number(win.mean.toFixed(1)) : null,
      scores: ranking.table.map(r => ({ index: r.index, name: r.name, mean: Number(r.mean.toFixed(1)), blockers: r.blockers })),
      rejected
    },
    plans,
    notes: uniq(items).map(t => ({ step: 4, source: 'judges', text: t }))
  }
}

// -----------------------------------------------------------------------------
// Steps 5-7: branch, build, specialists
// -----------------------------------------------------------------------------
const stepBranch = async () => {
  enter(5)
  if (!git.isRepo) return
  const b = await ask('branch', branchPrompt(), opt(5, MODELS.git, BRANCH_SCHEMA, { retries: 1 }))
  if (!b) stop('escalated', 'The branch agent failed twice, so no branch was created.', 5)
  if (b.created !== true) stop('escalated', 'The branch was not created: ' + (b.reason || 'the working tree was not clean.'), 5)
  S.branch = b.branch
  S.baseSha = b.base_sha || ''
}

const stepBuild = async (problem, chosen) => {
  enter(6)
  let blockers = []
  for (let attempt = 1; attempt <= limits.build; attempt++) {
    const b = await ask('build:' + attempt, buildPrompt(problem, chosen, 'build', null, blockers), opt(6, MODELS.build, BUILD_SCHEMA))
    if (b && b.complete === true) {
      if ((b.files_changed || []).length === 0) {
        blockers = ['The build reported complete but listed no changed files.']
        continue
      }
      S.build = b
      return
    }
    blockers = b ? (b.blockers || []).concat(b.complete === false && !(b.blockers || []).length ? ['The build reported incomplete without saying why.'] : []) : ['The build agent failed to return a result.']
  }
  stop('escalated', 'The build did not complete in ' + limits.build + ' attempt(s). ' + blockers.join('; '), 6)
}

const stepSpecialists = async (problem, chosen) => {
  enter(7)
  const picked = selectSpecialists(S.build)
  log('Specialist passes: ' + (picked.map(s => s.key).join(', ') || 'none'))
  for (const spec of picked) {
    const r = await ask('specialist:' + spec.key, specialistPrompt(problem, chosen, spec), opt(7, MODELS.specialist, SPECIALIST_SCHEMA))
    if (!r) {
      S.specialists.push({ key: spec.key, title: spec.title, ran: false, skill_used: '', fallback_used: false, changed: false, files_changed: [], summary: 'The specialist agent failed, so this pass did not happen.' })
      continue
    }
    S.specialists.push({
      key: spec.key, title: spec.title, ran: true,
      skill_used: r.skill_used || '', fallback_used: r.fallback_used === true || !r.skill_used,
      changed: r.changed === true, files_changed: r.files_changed || [], summary: r.summary || ''
    })
  }
  const fallbacks = S.specialists.filter(s => s.ran && s.fallback_used).map(s => s.key)
  if (fallbacks.length) S.caveats.push('These specialist passes used the built-in rubric because no matching skill was installed: ' + fallbacks.join(', ') + '.')
}

// -----------------------------------------------------------------------------
// Steps 8-9: test and debug
// -----------------------------------------------------------------------------
const normaliseTest = (r) => {
  const t = Object.assign({}, r)
  t.commands_run = r.commands_run || []
  t.failures = r.failures || []
  t.tests_added = r.tests_added || []
  t.confidence = r.confidence || { level: 'none', verified: [], not_verified: [] }
  t.confidence.verified = t.confidence.verified || []
  t.confidence.not_verified = t.confidence.not_verified || []
  return t
}

const hasEvidence = (t) => t.commands_run.some(c => c.exit_code === 0)

const runTests = async (problem, rerun) => {
  let r = await ask('test:' + (S.testRuns.length + 1), testPrompt(problem, rerun, false), opt(8, MODELS.test, TEST_SCHEMA, { retries: 1 }))
  if (!r) stop('escalated', 'The test agent failed twice, so nothing could be verified.', 8)
  let t = normaliseTest(r)
  if (t.applicable && t.passed && !hasEvidence(t)) {
    const note = 'Your previous report claimed the checks passed but listed no command that exited with 0. Run the real commands now and report their exit codes. If nothing can be run, set applicable=false and say why.'
    r = await ask('test-evidence:' + (S.testRuns.length + 1), testPrompt(problem, rerun, note), opt(8, MODELS.test, TEST_SCHEMA))
    if (r) t = normaliseTest(r)
    if (t.applicable && t.passed && !hasEvidence(t)) {
      t.applicable = false
      t.not_applicable_reason = 'No verification command was executed successfully, so the claimed pass could not be backed by evidence.'
      t.confidence.level = 'none'
      S.caveats.push('The test agent claimed a pass without any successful command, so the result was recorded as not verified.')
    }
  }
  if (t.applicable && t.passed) {
    const bad = t.commands_run.filter(c => c.exit_code !== 0)
    if (bad.length) S.caveats.push('The test agent reported a pass although ' + bad.length + ' command(s) exited non-zero: ' + bad.map(c => c.command).join('; ') + '.')
  }
  S.testRuns.push(t)
  S.lastTest = t
  return t
}

const stepTestAndDebug = async (problem, cycle) => {
  enter(8)
  let t = await runTests(problem, cycle > 1)
  for (let n = 1; n <= limits.debug && t.applicable && !t.passed; n++) {
    enter(9)
    const d = await ask('debug:' + cycle + '.' + n, debugPrompt(problem, t, cycle, n), opt(9, MODELS.debug, DEBUG_SCHEMA))
    if (d) S.debugs.push(d)
    enter(8)
    t = await runTests(problem, true)
  }
  if (t.applicable && !t.passed) {
    stop('escalated', 'The checks still fail after ' + limits.debug + ' debug attempt(s): ' + t.failures.map(f => f.name || f.message).slice(0, 5).join('; '), 9, { test_report: t })
  }
  return t
}

// -----------------------------------------------------------------------------
// Step 10: review
// -----------------------------------------------------------------------------
const severityRank = { blocker: 0, major: 1, minor: 2, nit: 3 }

const stepReview = async (problem, chosen, round) => {
  enter(10)
  const results = await parallel(REVIEW_LENSES.map(lens => () =>
    ask('review:' + round + ':' + lens.key, reviewPrompt(problem, chosen, lens, round), opt(10, MODELS.review, REVIEW_SCHEMA))))
  const lensDone = REVIEW_LENSES.filter((l, i) => results[i])
  const lensLost = REVIEW_LENSES.filter((l, i) => !results[i])
  if (lensLost.length) S.caveats.push('Review round ' + round + ' lost these reviewers, so those lenses did not run: ' + lensLost.map(l => l.key).join(', ') + '.')
  if (lensDone.length === 0) stop('escalated', 'Every reviewer failed in round ' + round + ', so the change was not reviewed.', 10)

  let n = 0
  const findings = []
  results.forEach((r, i) => {
    if (!r) return
    for (const f of (r.findings || [])) { n += 1; findings.push(Object.assign({ id: 'F' + n, lens: REVIEW_LENSES[i].key }, f)) }
  })
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity])   // stable, so ties keep their F1, F2, ... order
  const abortClaims = results.map((r, i) => (r && r.verdict === 'abort' ? { lens: REVIEW_LENSES[i].key, reason: r.abort_reason || '' } : null)).filter(Boolean)
  const heavy = findings.filter(f => f.severity === 'blocker' || f.severity === 'major')
  const toVerify = heavy.slice(0, MAX_VERIFIED_FINDINGS)
  const overflow = heavy.slice(MAX_VERIFIED_FINDINGS)

  const skills = uniq(results.filter(Boolean).map(r => r.skill_used).filter(Boolean))
  let confirmed = []
  let abortConfirmed = false
  let abortReason = ''
  if (toVerify.length > 0 || abortClaims.length > 0) {
    const v = await ask('verify:' + round, verifyPrompt(toVerify, abortClaims, round), opt(10, MODELS.verify, VERIFY_SCHEMA))
    if (v) {
      const ok = new Set((v.results || []).filter(x => x.confirmed === true).map(x => x.id))
      confirmed = toVerify.filter(f => ok.has(f.id))
      abortConfirmed = v.abort_confirmed === true && abortClaims.length > 0
      abortReason = v.abort_reason || (abortClaims[0] && abortClaims[0].reason) || ''
    } else {
      // No skeptic: be conservative and treat every verified-severity finding as real.
      confirmed = toVerify
      abortConfirmed = abortClaims.length > 0
      abortReason = (abortClaims[0] && abortClaims[0].reason) || ''
      S.caveats.push('The skeptic failed in review round ' + round + ', so every blocker and major finding was treated as confirmed.')
    }
  }
  if (overflow.length > 0) {
    // Too many to send to the skeptic. Never drop a blocker or major finding silently.
    confirmed = confirmed.concat(overflow)
    S.caveats.push('Review round ' + round + ' had ' + heavy.length + ' blocker or major findings; the ' + overflow.length + ' beyond the first ' + MAX_VERIFIED_FINDINGS + ' were not sent to the skeptic and were treated as confirmed.')
  }
  const confirmedIds = new Set(confirmed.map(f => f.id))
  const remaining = findings.filter(f => !confirmedIds.has(f.id))
  S.reviews.push({
    round, lenses_run: lensDone.map(l => l.key), skills_used: skills,
    findings: findings.length, confirmed: confirmed.map(f => ({ id: f.id, severity: f.severity, title: f.title, file: f.file || '' })),
    remaining: remaining.map(f => ({ severity: f.severity, title: f.title, file: f.file || '' }))
  })
  return { confirmed, remaining, abort: abortConfirmed, abortReason }
}

// -----------------------------------------------------------------------------
// Steps 12-14: document, commit, ship
// -----------------------------------------------------------------------------
const stepDocument = async (problem) => {
  enter(12)
  const d = await ask('document', docsPrompt(problem, ledger(problem)), opt(12, MODELS.docs, DOCS_SCHEMA, { retries: 1 }))
  if (!d) {
    S.claudeMd = { path: null, updated: false }
    S.caveats.push('The documentation agent failed twice, so ' + (opts.claudeMd ? 'the CLAUDE.md rundown was NOT written' : 'the pull request text was not prepared') + '.')
    return
  }
  S.claudeMd = { path: d.claude_md_path || null, updated: opts.claudeMd && d.claude_md_updated === true }
  if (opts.claudeMd && d.claude_md_updated !== true) S.caveats.push('The CLAUDE.md rundown was requested but the documentation agent reported that it did not update it.' + (d.notes ? ' ' + d.notes : ''))
}

const stepCommit = async (problem, chosen) => {
  enter(13)
  const c = await ask('commit', commitPrompt(problem, chosen), opt(13, MODELS.git, COMMIT_SCHEMA, { retries: 1 }))
  if (!c) stop('escalated', 'The commit agent failed twice. The work is on branch ' + S.branch + ' but is not committed.', 13)
  if (c.committed !== true || !c.sha) stop('escalated', 'The commit was not made: ' + (c.error || 'nothing was committed.'), 13)
  S.commit = { sha: c.sha, message: c.message || '', files_committed: c.files_committed || 0 }
  if (c.error) S.caveats.push('The commit agent noted: ' + c.error)
}

const fallbackFor = (withPush) => {
  const parts = []
  if (withPush) parts.push('git push -u ' + git.remote + ' ' + S.branch)
  parts.push('gh pr create --base ' + git.baseBranch + ' --head ' + S.branch + ' --fill')
  return parts.join('\n')
}

const coreResult = () => ({
  chosen: S.chosen && { name: S.chosen.name, rationale: S.chosen.rationale, mean_score: S.chosen.mean_score },
  test_report: S.lastTest,
  specialists: S.specialists,
  review: S.reviewSummary,
  claude_md: S.claudeMd,
  commit: S.commit
})

const stepShip = async () => {
  enter(14)
  let r = null
  for (let attempt = 1; attempt <= 2 && !r; attempt++) {
    r = await ask('ship:' + attempt, shipPrompt(attempt), opt(14, MODELS.git, SHIP_SCHEMA))
  }
  if (!r) {
    return finish('push_failed', Object.assign(coreResult(), {
      push_state: 'unknown',
      reason: 'The push and pull request agent failed twice, so it is not known whether anything was pushed.',
      fallback_command: fallbackFor(true)
    }))
  }
  const localSha = r.local_sha || (S.commit && S.commit.sha)
  const verified = r.pushed === true && sameSha(r.remote_sha, localSha) && sameSha(localSha, S.commit && S.commit.sha)
  if (!verified) {
    return finish('push_failed', Object.assign(coreResult(), {
      push_state: r.pushed === true ? 'unverified' : 'not_pushed',
      reason: r.push_error || 'The branch could not be confirmed on the remote: the remote SHA did not match the local commit.',
      fallback_command: r.fallback_command || fallbackFor(true)
    }))
  }
  const prOk = r.pr_created === true && /^https?:\/\/\S+\/pull\/\d+/.test(r.pr_url || '')
  return finish(prOk ? 'shipped' : 'shipped_no_pr', Object.assign(coreResult(), {
    pushed: true,
    pr_created: prOk,
    pr_url: prOk ? r.pr_url : null,
    pr_preexisting: prOk && r.pr_existing === true,
    compare_url: prOk ? null : (r.compare_url || null),
    fallback_command: prOk ? null : (r.fallback_command || fallbackFor(false)),
    ship_notes: r.notes || ''
  }))
}

// -----------------------------------------------------------------------------
// The state machine
// -----------------------------------------------------------------------------
const run = async () => {
  if (!idea) return finish('error', { reason: 'No idea reached the workflow. Ask the user what they want built.' })

  let problem
  let chosen
  let candidates = []
  let plans = []

  if (A.carry) {
    const c = A.carry
    if (!c.problem || !c.chosen || !c.chosen.plan) {
      return finish('error', { reason: 'carry is incomplete: problem and chosen.plan are required to resume at step 5.' })
    }
    problem = c.problem
    chosen = c.chosen
    candidates = c.candidates || []
    plans = c.plans || []
    feedback = (c.feedback || []).slice()
    S.restarts = lim(c.totalRestarts, 0, 0, 50)
    log('Resuming at step 5 with an approved plan: ' + chosen.name)
  } else {
    problem = await stepAnalyse()
    if (problem.needs_human === true) {
      return finish('needs_human', { problem, reason: 'Step 1 found a question that changes the scope and has no safe default.' })
    }
    candidates = await stepPropose(problem)
    plans = await stepPlan(problem, candidates)
    const picked = await stepChoose(problem, plans)
    chosen = picked.chosen
    plans = picked.plans
    feedback = picked.notes
    if (opts.gatePlan) {
      S.chosen = chosen
      return finish('awaiting_gate', {
        problem, candidates, plans, chosen, feedback,
        totalRestarts: S.restarts,
        nextStep: 5,
        summary: 'Plan chosen at step 4 and waiting for approval before anything is built.'
      })
    }
  }
  S.chosen = chosen

  await stepBranch()
  await stepBuild(problem, chosen)
  await stepSpecialists(problem, chosen)

  // Steps 8 to 11. A confirmed review finding sends the run back to step 8.
  let reviewed = false
  for (let round = 1; round <= limits.review && !reviewed; round++) {
    if (round > limits.test) stop('escalated', 'More than ' + limits.test + ' test cycle(s) were needed.', 8)
    await stepTestAndDebug(problem, round)
    const rv = await stepReview(problem, chosen, round)
    if (rv.abort) stop('aborted', rv.abortReason || 'A reviewer asked to abort and the skeptic agreed.', 10, { review: S.reviews })
    if (rv.confirmed.length === 0) {
      reviewed = true
      S.reviewSummary = { rounds: round, passed: true, fixed: S.reviews.slice(0, -1).flatMap(r => r.confirmed), remaining: rv.remaining.map(f => ({ severity: f.severity, title: f.title, file: f.file || '' })) }
      break
    }
    if (round === limits.review) {
      stop('escalated', 'Review still has ' + rv.confirmed.length + ' confirmed blocking finding(s) after ' + limits.review + ' round(s): ' + rv.confirmed.map(f => f.title).slice(0, 5).join('; '), 10, { open_findings: rv.confirmed })
    }
    enter(11)
    bumpRestart('review round ' + round + ' found ' + rv.confirmed.length + ' confirmed issue(s)', 11)
    const fixed = await ask('fix:' + round, buildPrompt(problem, chosen, 'fix', rv.confirmed, []), opt(11, MODELS.build, BUILD_SCHEMA))
    if (!fixed) S.caveats.push('The fix agent failed in round ' + round + ', so the findings may be unresolved.')
    for (const f of rv.remaining) feedback.push({ step: 10, source: 'review', text: f.severity + ': ' + f.title })
  }

  await stepDocument(problem)

  if (!git.isRepo) {
    return finish('built_not_shipped', Object.assign(coreResult(), {
      note: 'This directory is not a git repository, so there is no branch, commit or pull request. The changes are in the working tree.'
    }))
  }

  await stepCommit(problem, chosen)

  if (opts.stopBeforeShip) {
    return finish('built_not_shipped', Object.assign(coreResult(), {
      note: 'Stopped before shipping because stopBeforeShip was set. The work is committed locally on ' + S.branch + ' and nothing was pushed.',
      fallback_command: git.remote ? fallbackFor(true) : null
    }))
  }
  if (!git.remote) {
    return finish('built_not_shipped', Object.assign(coreResult(), {
      note: 'No git remote is configured, so nothing was pushed. The work is committed locally on ' + S.branch + '.'
    }))
  }

  return await stepShip()
}

try {
  return await run()
} catch (e) {
  if (e && e.__stop) {
    return finish(e.status, Object.assign({ reason: e.reason, stopped_at_step: e.step, test_report: S.lastTest, specialists: S.specialists }, e.extra))
  }
  if (isFatal(e)) {
    return finish('escalated', { reason: 'The workflow hit a hard limit: ' + msg(e), stopped_at_step: S.step, test_report: S.lastTest, specialists: S.specialists })
  }
  return finish('escalated', { reason: 'Internal error in the workflow: ' + msg(e), stopped_at_step: S.step, test_report: S.lastTest, specialists: S.specialists })
}
