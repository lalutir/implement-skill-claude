// A tiny stand-in for Claude Code's Workflow runtime, good enough to drive the
// state machine in implement-idea.js with scripted agent answers.
//
// It checks CONTROL FLOW only: ordering, loops, limits, status values and the
// honesty checks. It cannot tell you whether a real model follows the prompts.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
// IMPLEMENT_WORKFLOW_FILE lets you point the suite at a modified copy, which is how
// you check that the tests really fail when the workflow is broken (mutation testing).
export const WORKFLOW_FILE = process.env.IMPLEMENT_WORKFLOW_FILE || path.join(ROOT, 'implement-idea.js')

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

/** Split the workflow file into its `meta` literal and the async body. */
export function loadWorkflow(file = WORKFLOW_FILE) {
  const src = readFileSync(file, 'utf8')
  const start = src.indexOf('export const meta =')
  if (start < 0) throw new Error('no meta declaration')
  const open = src.indexOf('{', start)
  let depth = 0
  let quote = null
  let end = open
  for (; end < src.length; end++) {
    const c = src[end]
    if (quote) {
      if (c === '\\') end++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) break }
  }
  const metaSrc = src.slice(open, end + 1)
  const body = src.slice(0, start) + src.slice(end + 1)
  const meta = new Function('return (' + metaSrc + ')')()
  const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'workflow', 'args', 'budget', body)
  return { src, meta, metaSrc, fn }
}

/** Minimal JSON Schema check: type, enum, required, properties, items. */
export function validate(schema, value, at = '$') {
  const errs = []
  if (!schema) return errs
  const t = schema.type
  const typeOk = {
    object: v => v !== null && typeof v === 'object' && !Array.isArray(v),
    array: v => Array.isArray(v),
    string: v => typeof v === 'string',
    integer: v => Number.isInteger(v),
    number: v => typeof v === 'number',
    boolean: v => typeof v === 'boolean'
  }
  if (t && !typeOk[t](value)) return [at + ' should be ' + t + ' but is ' + JSON.stringify(value)]
  if (schema.enum && !schema.enum.includes(value)) errs.push(at + ' should be one of ' + schema.enum.join('|') + ' but is ' + JSON.stringify(value))
  if (t === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errs.push(at + '.' + k + ' is required')
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in value) errs.push(...validate(s, value[k], at + '.' + k))
  }
  if (t === 'array' && schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, at + '[' + i + ']')))
  return errs
}

export const SHA = 'a'.repeat(40)

/** Schema-valid default answers for every agent label: the clean happy path. */
export function defaults(call) {
  const l = call.label
  const planIds = [...call.prompt.matchAll(/"plan_id": (\d+)/g)].map(m => Number(m[1]))
  if (l === 'analyse') return fx.problem()
  if (l.startsWith('propose:')) return fx.candidate(l.split(':')[1])
  if (l.startsWith('plan:') || l.startsWith('plan-refine:')) return fx.plan()
  if (l.startsWith('judge:')) return { scores: planIds.map(id => fx.score(id, 8 - id)), preferred_plan_id: 0 }
  if (l === 'finalize-plan') return { plan: fx.plan(), rationale: 'Adds a theme toggle with the smallest change.', rejected: [{ name: 'Other', reason: 'Larger.' }], feedback_items: [] }
  if (l === 'branch') return { created: true, branch: 'implement/dark-mode', base_sha: 'b'.repeat(40), reason: '' }
  if (l.startsWith('build:') || l.startsWith('fix:')) return fx.build()
  if (l.startsWith('specialist:')) return fx.specialist()
  if (l.startsWith('test')) return fx.test()
  if (l.startsWith('debug:')) return { fixed: true, root_cause: 'Off by one.', fix_summary: 'Fixed the loop bound.', files_changed: ['src/app.ts'], skills_attempted: [], skill_used: '', fallback_used: true }
  if (l.startsWith('review:')) return fx.review()
  if (l.startsWith('verify:')) return { results: [], abort_confirmed: false, abort_reason: '' }
  if (l === 'document') return { claude_md_path: 'CLAUDE.md', claude_md_updated: true, pr_body_path: '.claude/runs/dark-mode/pr-body.md', notes: '' }
  if (l === 'commit') return { committed: true, sha: SHA, message: 'Add dark mode toggle', files_committed: 3, error: '' }
  if (l.startsWith('ship:')) return fx.ship()
  throw new Error('no default answer for agent label ' + l)
}

export const fx = {
  problem: (o = {}) => Object.assign({
    title: 'Dark mode toggle', summary: 'Add a theme toggle.', goals: ['Toggle the theme'], non_goals: [],
    acceptance_criteria: ['The choice persists'], assumptions: ['Plain CSS variables'], open_questions: [],
    needs_human: false, risk_level: 'low',
    environment: { is_git_repo: true, stack: ['typescript'], test_command: 'npm test', lint_command: '', build_command: '', conventions: [], claude_md_path: '', notes: '' }
  }, o),
  candidate: (key) => ({ name: 'Candidate ' + key, summary: 'Summary', approach: 'Approach', pros: ['p'], cons: ['c'], risks: [], effort: 'small', files: ['src/app.ts'] }),
  plan: () => ({
    title: 'Plan', steps: [{ n: 1, description: 'Do it', files: ['src/app.ts'] }],
    files: [{ path: 'src/app.ts', action: 'modify', purpose: 'Toggle' }], tests: [{ description: 'Toggle persists', kind: 'unit' }],
    risks: [], acceptance_mapping: [{ criterion: 'The choice persists', how_met: 'localStorage' }], rollback: 'Revert'
  }),
  score: (id, score, extra = {}) => Object.assign({ plan_id: id, score, strengths: ['s'], weaknesses: [], blockers: [] }, extra),
  build: (o = {}) => Object.assign({
    complete: true, files_changed: ['src/app.ts'], tests_added: ['src/app.test.ts'],
    touches: { ui: false, backend: false, data: false, performance: false, devops: false, security_sensitive: false, docs_only: false },
    deviations_from_plan: [], blockers: [], notes: ''
  }, o),
  specialist: (o = {}) => Object.assign({
    changed: false, files_changed: [], applied: [], declined: [], checks_run: [], summary: 'Nothing to change.',
    skills_attempted: ['x'], skill_used: 'x', fallback_used: false
  }, o),
  test: (o = {}) => Object.assign({
    applicable: true, not_applicable_reason: '',
    commands_run: [{ command: 'npm test', exit_code: 0, summary: '12 passed' }], tests_added: [], passed: true, failures: [],
    confidence: { level: 'high', verified: ['unit tests'], not_verified: ['manual browser check'] },
    skills_attempted: [], skill_used: '', fallback_used: true
  }, o),
  testFail: () => fx.test({
    passed: false, commands_run: [{ command: 'npm test', exit_code: 1, summary: '1 failed' }],
    failures: [{ name: 'toggle persists', file: 'src/app.test.ts', message: 'expected dark' }],
    confidence: { level: 'low', verified: [], not_verified: ['everything'] }
  }),
  review: (o = {}) => Object.assign({ verdict: 'pass', abort_reason: '', findings: [], skills_attempted: [], skill_used: '', fallback_used: true }, o),
  finding: (severity, title, o = {}) => Object.assign({ severity, title, detail: 'detail', file: 'src/app.ts', line: 3, suggested_fix: 'fix' }, o),
  ship: (o = {}) => Object.assign({
    pushed: true, push_error: '', local_sha: SHA, remote_sha: SHA, pr_created: true,
    pr_url: 'https://github.com/acme/app/pull/7', pr_existing: false, compare_url: '', fallback_command: '', notes: ''
  }, o)
}

/**
 * Run the workflow once.
 * `rules` is a list of [matcher, handler]. matcher is a label prefix or a RegExp.
 * handler(call, ctx) returns an answer, null (the agent died), an Error (the agent
 * threw) or undefined (fall through to the next rule, then to the defaults).
 */
export async function exec(rules = [], args = {}, extra = {}) {
  const wf = loadWorkflow()
  const calls = []
  const logs = []
  const phases = []
  const violations = []

  const ctxFor = (call) => ({
    calls,
    count: (prefix) => calls.filter(c => c.label.startsWith(prefix)).length,
    prior: (prefix) => calls.filter(c => c !== call && c.label.startsWith(prefix)).length
  })

  const agent = async (prompt, o = {}) => {
    const call = { label: o.label, prompt, opts: o }
    calls.push(call)
    let out
    for (const [matcher, handler] of rules) {
      const hit = matcher instanceof RegExp ? matcher.test(call.label) : call.label.startsWith(matcher)
      if (!hit) continue
      out = typeof handler === 'function' ? handler(call, ctxFor(call)) : handler
      if (out !== undefined) break
    }
    if (out === undefined) out = defaults(call)
    if (out instanceof Error) throw out
    if (out !== null && o.schema) {
      const errs = validate(o.schema, out)
      if (errs.length) violations.push(call.label + ': ' + errs.join('; '))
    }
    return out
  }
  const parallel = async (thunks) => Promise.all(thunks.map(async t => { try { return await t() } catch { return null } }))
  const pipeline = async () => { throw new Error('pipeline is not used by implement-idea.js') }
  const phase = (t) => phases.push(t)
  const log = (m) => logs.push(String(m))
  const workflow = async () => { throw new Error('nested workflows are not used') }
  const budget = extra.budget || { total: null, spent: () => 0, remaining: () => Infinity }

  const base = {
    idea: 'Add a dark mode toggle', slug: 'dark-mode', runDir: '.claude/runs/dark-mode',
    git: { isRepo: true, baseBranch: 'main', remote: 'origin' }
  }
  const result = await wf.fn(agent, parallel, pipeline, phase, log, workflow, Object.assign(base, args), budget)
  return { result, calls, logs, phases, violations, labels: calls.map(c => c.label) }
}
