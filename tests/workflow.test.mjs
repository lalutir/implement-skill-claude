// Run with:  node --test tests/
// Drives implement-idea.js against a mocked Workflow runtime. See harness.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { exec, loadWorkflow, fx, SHA, ROOT } from './harness.mjs'

const idx = (labels, prefix) => labels.findIndex(l => l.startsWith(prefix))
const has = (labels, prefix) => labels.some(l => l.startsWith(prefix))
const count = (labels, prefix) => labels.filter(l => l.startsWith(prefix)).length
const clean = (r) => assert.deepEqual(r.violations, [], 'a scripted answer broke its own schema')

// -----------------------------------------------------------------------------
// Static properties of the file
// -----------------------------------------------------------------------------
test('meta is a pure literal with 14 phases', () => {
  const { meta, metaSrc } = loadWorkflow()
  assert.equal(meta.name, 'implement-idea')
  assert.ok(meta.description.length > 20)
  assert.equal(meta.phases.length, 14)
  assert.ok(!metaSrc.includes('`'), 'template string in meta')
  assert.ok(!metaSrc.includes('...'), 'spread in meta')
  assert.ok(!/[A-Za-z_$][\w$]*\s*\(/.test(metaSrc), 'something that looks like a call in meta')
  for (const bad of ['__proto__', 'constructor', 'prototype']) assert.ok(!metaSrc.includes(bad), bad)
})

test('meta phases match the phase titles used by the code', () => {
  const { meta, src } = loadWorkflow()
  const block = src.slice(src.indexOf('const PHASE = {'), src.indexOf('}', src.indexOf('const PHASE = {')))
  const used = [...block.matchAll(/(\d+): '([A-Za-z]+)'/g)].map(m => m[2])
  assert.equal(used.length, 14)
  assert.deepEqual(meta.phases.map(p => p.title), used)
})

test('the file avoids everything the Workflow sandbox bans', () => {
  const { src } = loadWorkflow()
  const code = src.replace(/\/\/.*$/gm, '')
  for (const [re, name] of [[/Math\.random\s*\(/, 'Math.random'], [/Date\.now\s*\(/, 'Date.now'], [/new\s+Date\s*\(/, 'new Date'],
    [/\brequire\s*\(/, 'require'], [/\bprocess\./, 'process'], [/\bfetch\s*\(/, 'fetch'], [/\bwhile\s*\(\s*true/, 'while(true)']]) {
    assert.ok(!re.test(code), name + ' is not allowed')
  }
})

// -----------------------------------------------------------------------------
// Happy path
// -----------------------------------------------------------------------------
test('clean run ships, in step order, with roughly 20 agents', async () => {
  const r = await exec()
  clean(r)
  const x = r.result
  assert.equal(x.status, 'shipped')
  assert.equal(x.pr_created, true)
  assert.equal(x.pr_url, 'https://github.com/acme/app/pull/7')
  assert.equal(x.branch, 'implement/dark-mode')
  assert.equal(x.partial, false)
  assert.equal(x.total_restarts, 0)
  assert.deepEqual(x.degraded, [])
  assert.equal(x.artefacts, '.claude/runs/dark-mode')
  assert.equal(x.fallback_command, null)
  assert.equal(x.commit.sha, SHA)
  assert.equal(x.test_report.confidence.level, 'high')
  assert.ok(r.calls.length >= 18 && r.calls.length <= 30, 'agent count was ' + r.calls.length)

  const order = ['analyse', 'propose:', 'plan:', 'judge:', 'finalize-plan', 'branch', 'build:', 'specialist:', 'test:', 'review:', 'document', 'commit', 'ship:']
  const at = order.map(p => idx(r.labels, p))
  assert.ok(at.every(i => i >= 0), 'every step ran: ' + at)
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'steps ran out of order: ' + r.labels.join(' > '))
})

test('every agent call carries a phase and the idea reaches step 1 verbatim', async () => {
  const idea = 'Make the "export" button work offline\nand add a retry'
  const r = await exec([], { idea })
  assert.ok(r.calls.every(c => c.opts.phase), 'an agent had no phase')
  assert.ok(r.calls.find(c => c.label === 'analyse').prompt.includes(idea))
})

test('prompts are deterministic, so Workflow resume can reuse them', async () => {
  const a = await exec()
  const b = await exec()
  assert.deepEqual(a.calls.map(c => [c.label, c.prompt]), b.calls.map(c => [c.label, c.prompt]))
})

// -----------------------------------------------------------------------------
// Steps 1-4
// -----------------------------------------------------------------------------
test('needs_human stops after step 1 and hands back the questions', async () => {
  const q = { question: 'Web app or CLI?', why_it_matters: 'Different deliverable', scope_changing: true, default_assumption: '' }
  const r = await exec([['analyse', () => fx.problem({ needs_human: true, open_questions: [q] })]])
  assert.equal(r.result.status, 'needs_human')
  assert.equal(r.result.problem.open_questions[0].question, 'Web app or CLI?')
  assert.ok(!has(r.labels, 'propose:'))
})

test('needs_human without a scope-changing question proceeds, with a caveat', async () => {
  const r = await exec([['analyse', () => fx.problem({ needs_human: true })]])
  assert.equal(r.result.status, 'shipped')
  assert.ok(r.result.caveats.some(c => c.includes('no scope-changing question')))
})

test('missing idea returns error and calls no agent', async () => {
  const r = await exec([], { idea: '   ' })
  assert.equal(r.result.status, 'error')
  assert.equal(r.calls.length, 0)
})

test('analysis agent dying twice escalates at step 1', async () => {
  const r = await exec([['analyse', () => null]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 1)
  assert.equal(r.result.degraded.length, 2)
})

test('one proposer dying is tolerated, all dying is not', async () => {
  const some = await exec([['propose:robust', () => null]])
  assert.equal(some.result.status, 'shipped')
  assert.equal(count(some.labels, 'plan:'), 2)
  assert.ok(some.result.caveats.some(c => c.includes('Only 2 of 3')))
  assert.ok(some.result.degraded.length >= 1)

  const none = await exec([['propose:', () => null]])
  assert.equal(none.result.status, 'escalated')
  assert.equal(none.result.stopped_at_step, 2)
})

test('highest mean wins and ties go to the lower index', async () => {
  const win = await exec([['judge:', (c) => ({ scores: [fx.score(0, 6), fx.score(1, 9), fx.score(2, 7)] })]])
  assert.equal(win.result.chosen.name, 'Candidate idiomatic')

  const tie = await exec([['judge:', () => ({ scores: [fx.score(0, 8), fx.score(1, 8), fx.score(2, 8)] })]])
  assert.equal(tie.result.chosen.name, 'Candidate minimal')
})

test('a weak winner triggers a refinement round, then proceeds', async () => {
  const r = await exec([['judge:', (c) => {
    const ids = [...c.prompt.matchAll(/"plan_id": (\d+)/g)].map(m => Number(m[1]))
    return { scores: ids.map(id => fx.score(id, c.label.endsWith(':1') ? 4 : 8)) }
  }]])
  clean(r)
  assert.equal(r.result.status, 'shipped')
  assert.equal(count(r.labels, 'plan-refine:'), 2)
  assert.equal(count(r.labels, 'judge:'), 6)
})

test('a winner that keeps its blockers escalates at step 4', async () => {
  const r = await exec([['judge:', (c) => {
    const ids = [...c.prompt.matchAll(/"plan_id": (\d+)/g)].map(m => Number(m[1]))
    return { scores: ids.map(id => fx.score(id, 8, { blockers: ['violates the acceptance criteria'] })) }
  }]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 4)
  assert.ok(!has(r.labels, 'branch'))
})

test('low scores after the last round are accepted with a caveat', async () => {
  const r = await exec([['judge:', (c) => {
    const ids = [...c.prompt.matchAll(/"plan_id": (\d+)/g)].map(m => Number(m[1]))
    return { scores: ids.map(id => fx.score(id, 5)) }
  }]], { limits: { planRounds: 2 } })
  assert.equal(r.result.status, 'shipped')
  assert.ok(r.result.caveats.some(c => c.includes('scored only 5.0')))
})

test('all judges failing falls back to the first plan with a caveat', async () => {
  const r = await exec([['judge:', () => null]])
  assert.equal(r.result.status, 'shipped')
  assert.ok(r.result.caveats.some(c => c.includes('No judge returned a score')))
})

// -----------------------------------------------------------------------------
// The gate and resuming from it
// -----------------------------------------------------------------------------
test('gatePlan stops after step 4 and the carry resumes at step 5', async () => {
  const g = await exec([], { gatePlan: true })
  const x = g.result
  assert.equal(x.status, 'awaiting_gate')
  assert.equal(x.nextStep, 5)
  assert.ok(x.problem && x.candidates.length === 3 && x.plans.length === 3 && x.chosen.plan)
  assert.ok(Array.isArray(x.feedback))
  assert.ok(!has(g.labels, 'branch') && !has(g.labels, 'build:'))

  const carry = { problem: x.problem, candidates: x.candidates, plans: x.plans, chosen: x.chosen, feedback: x.feedback, totalRestarts: 2, nextStep: 5 }
  const r = await exec([], { gatePlan: false, carry })
  clean(r)
  assert.equal(r.result.status, 'shipped')
  assert.ok(!has(r.labels, 'analyse') && !has(r.labels, 'propose:') && !has(r.labels, 'judge:'))
  assert.equal(r.result.total_restarts, 2, 'restarts survive the carry')
  assert.equal(r.result.partial, true)
})

test('a carry without a plan is an error', async () => {
  const r = await exec([], { carry: { problem: fx.problem() } })
  assert.equal(r.result.status, 'error')
  assert.equal(r.calls.length, 0)
})

test('user feedback in the carry reaches the build prompt', async () => {
  const g = await exec([], { gatePlan: true })
  const x = g.result
  const carry = { problem: x.problem, chosen: x.chosen, feedback: [{ step: 4, source: 'user', text: 'Use the existing ThemeProvider' }], totalRestarts: 0, nextStep: 5 }
  const r = await exec([], { carry })
  assert.ok(r.calls.find(c => c.label === 'build:1').prompt.includes('Use the existing ThemeProvider'))
})

// -----------------------------------------------------------------------------
// Steps 5-7
// -----------------------------------------------------------------------------
test('a dirty tree at branch time escalates at step 5 and builds nothing', async () => {
  const r = await exec([['branch', () => ({ created: false, branch: '', base_sha: '', reason: 'working tree has changes' })]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 5)
  assert.ok(!has(r.labels, 'build:'))
})

test('the build retries with its blockers, then gives up at step 6', async () => {
  const flaky = await exec([['build:', (c, x) => (x.count('build:') === 1 ? fx.build({ complete: false, blockers: ['missing API key'] }) : undefined)]])
  assert.equal(flaky.result.status, 'shipped')
  assert.ok(flaky.calls.find(c => c.label === 'build:2').prompt.includes('missing API key'))

  const never = await exec([['build:', () => fx.build({ complete: false, blockers: ['still stuck'] })]])
  assert.equal(never.result.status, 'escalated')
  assert.equal(never.result.stopped_at_step, 6)
  assert.equal(count(never.labels, 'build:'), 3)

  const empty = await exec([['build:', () => fx.build({ files_changed: [] })]])
  assert.equal(empty.result.status, 'escalated', 'a build that changes no files must not ship')
})

test('default specialists are security then simplify, with the registered skills in the prompt', async () => {
  const r = await exec()
  const specs = r.labels.filter(l => l.startsWith('specialist:'))
  assert.deepEqual(specs, ['specialist:security', 'specialist:simplify'])
  const p = r.calls.find(c => c.label === 'specialist:security').prompt
  assert.ok(p.includes('security-review') && p.includes('Built-in rubric'))
  assert.ok(r.calls.find(c => c.label === 'specialist:simplify').prompt.includes('simplify, karpathy-check'))
})

test('touch flags and path hints select the right specialists, in registry order', async () => {
  const r = await exec([['build:', () => fx.build({
    files_changed: ['web/Button.tsx', 'db/migrations/001_add.sql', 'Dockerfile'],
    touches: { ui: false, backend: true, data: false, performance: true, devops: false, security_sensitive: false, docs_only: false }
  })]])
  const specs = r.labels.filter(l => l.startsWith('specialist:')).map(l => l.split(':')[1])
  assert.deepEqual(specs, ['ui-ux', 'backend', 'data', 'performance', 'devops', 'security', 'simplify'])
  assert.ok(specs.indexOf('simplify') === specs.length - 1, 'simplify runs last')
})

test('a docs-only change skips the always-on specialists', async () => {
  const r = await exec([['build:', () => fx.build({ files_changed: ['README.md'] })]])
  assert.equal(count(r.labels, 'specialist:'), 0)
  assert.equal(r.result.status, 'shipped')
})

test('the specialists option: none, an explicit list, and an unknown key', async () => {
  const none = await exec([], { specialists: 'none' })
  assert.equal(count(none.labels, 'specialist:'), 0)

  const pick = await exec([], { specialists: 'ui-ux,simplify' })
  assert.deepEqual(pick.labels.filter(l => l.startsWith('specialist:')), ['specialist:ui-ux', 'specialist:simplify'])

  const bad = await exec([], { specialists: ['security', 'nonsense'] })
  assert.deepEqual(bad.labels.filter(l => l.startsWith('specialist:')), ['specialist:security'])
  assert.ok(bad.result.caveats.some(c => c.includes('nonsense')))
})

test('a specialist that used the built-in rubric is reported, not hidden', async () => {
  const r = await exec([['specialist:security', () => fx.specialist({ skill_used: '', fallback_used: true, skills_attempted: ['security-review'] })]])
  const s = r.result.specialists.find(x => x.key === 'security')
  assert.equal(s.fallback_used, true)
  assert.ok(r.result.caveats.some(c => c.includes('built-in rubric') && c.includes('security')))
  assert.equal(r.result.specialists.find(x => x.key === 'simplify').fallback_used, false)
})

test('a dead specialist is recorded as not run', async () => {
  const r = await exec([['specialist:simplify', () => null]])
  const s = r.result.specialists.find(x => x.key === 'simplify')
  assert.equal(s.ran, false)
  assert.ok(r.result.degraded.length >= 1)
  assert.equal(r.result.status, 'shipped')
})

// -----------------------------------------------------------------------------
// Steps 8-9: test and debug
// -----------------------------------------------------------------------------
test('failing checks go to debug and then pass', async () => {
  const r = await exec([['test:', (c, x) => (x.count('test:') === 1 ? fx.testFail() : undefined)]])
  clean(r)
  assert.equal(r.result.status, 'shipped')
  assert.equal(count(r.labels, 'debug:'), 1)
  assert.equal(count(r.labels, 'test:'), 2)
  assert.ok(r.calls.filter(c => c.label.startsWith('test:'))[1].prompt.includes('Do not write new tests'))
})

test('checks that never pass escalate at step 9 and nothing is committed', async () => {
  const r = await exec([['test:', () => fx.testFail()]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 9)
  assert.equal(count(r.labels, 'debug:'), 3)
  assert.equal(r.result.test_report.passed, false)
  assert.ok(!has(r.labels, 'commit') && !has(r.labels, 'ship:') && !has(r.labels, 'document'))
})

test('a pass claimed without evidence is re-asked, then recorded as not verified', async () => {
  const unbacked = () => fx.test({ commands_run: [] })
  const r = await exec([['test', unbacked]])
  assert.equal(r.result.status, 'shipped')
  assert.ok(has(r.labels, 'test-evidence:'))
  assert.equal(r.result.test_report.applicable, false)
  assert.equal(r.result.test_report.confidence.level, 'none')
  assert.ok(r.result.caveats.some(c => c.includes('without any successful command')))

  const fixed = await exec([['test', (c, x) => (c.label.startsWith('test:') ? unbacked() : fx.test())]])
  assert.equal(fixed.result.test_report.applicable, true)
  assert.ok(!fixed.result.caveats.some(c => c.includes('without any successful command')))
})

test('applicable=false is passed through with its reason', async () => {
  const r = await exec([['test:', () => fx.test({ applicable: false, passed: false, commands_run: [], not_applicable_reason: 'docs only', confidence: { level: 'none', verified: [], not_verified: ['everything'] } })]])
  assert.equal(r.result.status, 'shipped')
  assert.equal(r.result.test_report.applicable, false)
  assert.equal(r.result.test_report.not_applicable_reason, 'docs only')
  assert.equal(count(r.labels, 'debug:'), 0)
})

test('a test agent dying twice escalates at step 8', async () => {
  const r = await exec([['test:', () => null]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 8)
})

// -----------------------------------------------------------------------------
// Steps 10-11: review and restarts
// -----------------------------------------------------------------------------
test('a confirmed blocker is fixed, re-tested and re-reviewed, and counted as a restart', async () => {
  const blocker = fx.finding('blocker', 'Crashes on empty input')
  const r = await exec([
    ['review:1:correctness', () => fx.review({ verdict: 'fix', findings: [blocker] })],
    ['verify:1', () => ({ results: [{ id: 'F1', confirmed: true, reason: 'reproduced' }], abort_confirmed: false, abort_reason: '' })]
  ])
  clean(r)
  assert.equal(r.result.status, 'shipped')
  assert.equal(r.result.partial, true)
  assert.equal(r.result.total_restarts, 1)
  assert.ok(has(r.labels, 'fix:1'))
  assert.equal(count(r.labels, 'test:'), 2, 'tests re-run after the fix')
  assert.equal(count(r.labels, 'review:'), 6, 'two full review rounds')
  assert.ok(r.calls.find(c => c.label === 'fix:1').prompt.includes('Crashes on empty input'))
  assert.equal(r.result.review.rounds, 2)
  assert.equal(r.result.review.fixed.length, 1)
})

test('a finding the skeptic refutes is not fixed', async () => {
  const r = await exec([
    ['review:1:risk', () => fx.review({ verdict: 'fix', findings: [fx.finding('major', 'Possible race'), fx.finding('minor', 'Rename x')] })],
    ['verify:1', () => ({ results: [{ id: 'F1', confirmed: false, reason: 'guarded by a lock' }], abort_confirmed: false, abort_reason: '' })]
  ])
  assert.equal(r.result.status, 'shipped')
  assert.equal(r.result.total_restarts, 0)
  assert.ok(!has(r.labels, 'fix:'))
  assert.equal(r.result.review.remaining.length, 2, 'refuted and minor findings stay on the record')
})

test('findings beyond the skeptic cap are treated as confirmed, never dropped', async () => {
  const many = Array.from({ length: 14 }, (_, i) => fx.finding('major', 'Problem ' + (i + 1)))
  const r = await exec([
    ['review:1:correctness', () => fx.review({ verdict: 'fix', findings: many })],
    ['verify:1', (c) => {
      const ids = [...c.prompt.matchAll(/"id": "(F\d+)"/g)].map(m => m[1])
      assert.equal(ids.length, 12, 'only 12 findings go to the skeptic')
      return { results: ids.map(id => ({ id, confirmed: false, reason: 'refuted' })), abort_confirmed: false, abort_reason: '' }
    }]
  ])
  clean(r)
  assert.ok(has(r.labels, 'fix:1'), 'the two unverified findings still trigger a fix')
  const fixPrompt = r.calls.find(c => c.label === 'fix:1').prompt
  assert.ok(fixPrompt.includes('Problem 13') && fixPrompt.includes('Problem 14') && !fixPrompt.includes('Problem 1"'))
  assert.ok(r.result.caveats.some(c => c.includes('beyond the first 12')))
})

test('an object schema never carries an empty required array', () => {
  const { src } = loadWorkflow()
  assert.ok(src.includes('if (r.length > 0) o.required = r'))
  assert.ok(!/required: \[\]/.test(src))
})

test('minor findings never trigger the skeptic or a fix', async () => {
  const r = await exec([['review:1:maintainability', () => fx.review({ verdict: 'pass', findings: [fx.finding('minor', 'Typo'), fx.finding('nit', 'Spacing')] })]])
  assert.ok(!has(r.labels, 'verify:') && !has(r.labels, 'fix:'))
  assert.equal(r.result.review.remaining.length, 2)
})

test('a skeptic that dies makes the run treat the findings as real', async () => {
  const r = await exec([
    ['review:1:correctness', () => fx.review({ verdict: 'fix', findings: [fx.finding('blocker', 'Bad')] })],
    ['verify:', () => null]
  ], { limits: { review: 2 } })
  assert.ok(r.result.caveats.some(c => c.includes('skeptic failed')))
  assert.ok(has(r.labels, 'fix:1'))
})

test('review that never passes escalates at step 10 with the open findings', async () => {
  const r = await exec([
    ['review:', () => fx.review({ verdict: 'fix', findings: [fx.finding('blocker', 'Still wrong')] })],
    ['verify:', () => ({ results: [{ id: 'F1', confirmed: true, reason: 'yes' }, { id: 'F2', confirmed: true, reason: 'yes' }, { id: 'F3', confirmed: true, reason: 'yes' }], abort_confirmed: false, abort_reason: '' })]
  ], { limits: { review: 2 } })
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 10)
  assert.ok(r.result.open_findings.length >= 1)
  assert.equal(r.result.total_restarts, 1)
  assert.ok(!has(r.labels, 'commit'))
})

test('the total restart budget is enforced', async () => {
  const r = await exec([
    ['review:', () => fx.review({ verdict: 'fix', findings: [fx.finding('blocker', 'Wrong')] })],
    ['verify:', () => ({ results: [{ id: 'F1', confirmed: true, reason: 'yes' }, { id: 'F2', confirmed: true, reason: 'yes' }, { id: 'F3', confirmed: true, reason: 'yes' }], abort_confirmed: false, abort_reason: '' })]
  ], { limits: { totalRestarts: 0, review: 3 } })
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 11)
  assert.ok(r.result.reason.includes('restart budget'))
  assert.ok(!has(r.labels, 'fix:'), 'no fix is attempted once the budget is gone')
})

test('a confirmed abort ends the run as aborted, an unconfirmed one does not', async () => {
  const abort = await exec([
    ['review:1:risk', () => fx.review({ verdict: 'abort', abort_reason: 'Deletes user data' })],
    ['verify:1', () => ({ results: [], abort_confirmed: true, abort_reason: 'It does delete user data' })]
  ])
  assert.equal(abort.result.status, 'aborted')
  assert.equal(abort.result.stopped_at_step, 10)
  assert.ok(abort.result.reason.includes('delete user data'))
  assert.ok(!has(abort.labels, 'commit'))

  const noise = await exec([
    ['review:1:risk', () => fx.review({ verdict: 'abort', abort_reason: 'Looks scary' })],
    ['verify:1', () => ({ results: [], abort_confirmed: false, abort_reason: '' })]
  ])
  assert.equal(noise.result.status, 'shipped')
})

test('a lost reviewer is flagged, and losing every reviewer escalates', async () => {
  const one = await exec([['review:1:risk', () => null]])
  assert.equal(one.result.status, 'shipped')
  assert.ok(one.result.caveats.some(c => c.includes('lost these reviewers')))

  const all = await exec([['review:', () => null]])
  assert.equal(all.result.status, 'escalated')
  assert.equal(all.result.stopped_at_step, 10)
})

// -----------------------------------------------------------------------------
// Steps 12-14
// -----------------------------------------------------------------------------
test('the documentation prompt carries the CLAUDE.md rules, the slug markers and the real ledger', async () => {
  const r = await exec([], { invocation: '/implement --gate-plan Add a dark mode toggle', date: '2026-11-15' })
  const p = r.calls.find(c => c.label === 'document').prompt
  assert.ok(p.includes('<!-- implement:run:dark-mode:start -->') && p.includes('<!-- implement:run:dark-mode:end -->'))
  assert.ok(p.includes('## /implement run log'))
  assert.ok(p.includes('Never delete, reorder or rewrite existing content'))
  assert.ok(p.includes('/implement --gate-plan Add a dark mode toggle') && p.includes('2026-11-15'))
  assert.ok(p.includes('"specialists"') && p.includes('security') && p.includes('"tests"'))
  assert.ok(p.includes('pr-body.md'))
  assert.equal(r.result.claude_md.updated, true)
})

test('claudeMd=false never asks for CLAUDE.md edits', async () => {
  const r = await exec([], { claudeMd: false })
  const p = r.calls.find(c => c.label === 'document').prompt
  assert.ok(p.includes('Do NOT create or edit CLAUDE.md'))
  assert.ok(!p.includes('<!-- implement:run'))
  assert.equal(r.result.claude_md.updated, false)
  assert.equal(r.result.status, 'shipped')
})

test('a documentation agent that dies is flagged but does not block shipping', async () => {
  const r = await exec([['document', () => null]])
  assert.equal(r.result.status, 'shipped')
  assert.ok(r.result.caveats.some(c => c.includes('CLAUDE.md rundown was NOT written')))
  assert.equal(r.result.claude_md.updated, false)
})

test('the documentation step runs before the commit so CLAUDE.md is part of it', async () => {
  const r = await exec()
  assert.ok(idx(r.labels, 'document') < idx(r.labels, 'commit'))
})

test('a failed commit escalates at step 13 and nothing is pushed', async () => {
  const r = await exec([['commit', () => ({ committed: false, sha: '', message: '', files_committed: 0, error: 'pre-commit hook failed' })]])
  assert.equal(r.result.status, 'escalated')
  assert.equal(r.result.stopped_at_step, 13)
  assert.ok(r.result.reason.includes('pre-commit hook failed'))
  assert.ok(!has(r.labels, 'ship:'))
})

test('stopBeforeShip commits locally and does not push', async () => {
  const r = await exec([], { stopBeforeShip: true })
  assert.equal(r.result.status, 'built_not_shipped')
  assert.equal(r.result.commit.sha, SHA)
  assert.ok(has(r.labels, 'commit') && !has(r.labels, 'ship:'))
  assert.ok(r.result.fallback_command.includes('git push -u origin implement/dark-mode'))
})

test('outside a git repository nothing git-related runs', async () => {
  const r = await exec([], { git: { isRepo: false, baseBranch: 'main', remote: null } })
  assert.equal(r.result.status, 'built_not_shipped')
  assert.equal(r.result.branch, null)
  assert.ok(r.result.note.includes('not a git repository'))
  for (const p of ['branch', 'commit', 'ship:']) assert.ok(!has(r.labels, p), p)
  assert.ok(has(r.labels, 'document'))
  assert.ok(r.calls.find(c => c.label === 'specialist:security').prompt.includes('not a git repository'))
})

test('no remote means a local commit and no push', async () => {
  const r = await exec([], { git: { isRepo: true, baseBranch: 'main', remote: null } })
  assert.equal(r.result.status, 'built_not_shipped')
  assert.ok(has(r.labels, 'commit') && !has(r.labels, 'ship:'))
  assert.ok(r.result.note.includes('No git remote'))
})

test('a base branch other than main is passed through to the git agents', async () => {
  const r = await exec([], { git: { isRepo: true, baseBranch: 'develop', remote: 'upstream' } })
  assert.ok(r.calls.find(c => c.label === 'branch').prompt.includes('git switch develop'))
  assert.ok(r.calls.find(c => c.label === 'ship:1').prompt.includes('git push -u upstream implement/dark-mode'))
  assert.equal(r.result.base, 'develop')
})

// -----------------------------------------------------------------------------
// Step 14: honest reporting about the push and the pull request
// -----------------------------------------------------------------------------
test('push agent dying twice is push_failed with an unknown push state', async () => {
  const r = await exec([['ship:', () => null]])
  assert.equal(r.result.status, 'push_failed')
  assert.equal(r.result.push_state, 'unknown')
  assert.ok(r.result.fallback_command.includes('git push -u origin implement/dark-mode'))
  assert.ok(r.result.fallback_command.includes('gh pr create --base main --head implement/dark-mode'))
  assert.equal(r.result.commit.sha, SHA, 'the local commit is reported')
  assert.equal(r.result.degraded.length, 2)
})

test('push agent dying once is retried and the retry is told to check what exists', async () => {
  const r = await exec([['ship:1', () => null]])
  assert.equal(r.result.status, 'shipped')
  assert.equal(r.result.degraded.length, 1)
  assert.ok(r.calls.find(c => c.label === 'ship:2').prompt.includes('Check what already exists'))
})

test('a push that cannot be matched to the local commit is not reported as pushed', async () => {
  const r = await exec([['ship:', () => fx.ship({ remote_sha: 'c'.repeat(40) })]])
  assert.equal(r.result.status, 'push_failed')
  assert.equal(r.result.push_state, 'unverified')
  assert.equal(r.result.pr_url, undefined)
})

test('a rejected push is push_failed with a known state', async () => {
  const r = await exec([['ship:', () => fx.ship({ pushed: false, remote_sha: '', pr_created: false, pr_url: '', push_error: 'non-fast-forward' })]])
  assert.equal(r.result.status, 'push_failed')
  assert.equal(r.result.push_state, 'not_pushed')
  assert.equal(r.result.reason, 'non-fast-forward')
})

test('a push without a pull request is shipped_no_pr and never shows a URL', async () => {
  const r = await exec([['ship:', () => fx.ship({ pr_created: false, pr_url: '', compare_url: 'https://github.com/acme/app/compare/main...implement/dark-mode', fallback_command: '' })]])
  assert.equal(r.result.status, 'shipped_no_pr')
  assert.equal(r.result.pr_created, false)
  assert.equal(r.result.pr_url, null)
  assert.ok(r.result.compare_url.includes('compare'))
  assert.ok(r.result.fallback_command.startsWith('gh pr create --base main --head implement/dark-mode'))
})

test('a pull request claimed with a URL that is not a pull request URL is rejected', async () => {
  const r = await exec([['ship:', () => fx.ship({ pr_created: true, pr_url: 'https://github.com/acme/app' })]])
  assert.equal(r.result.status, 'shipped_no_pr')
  assert.equal(r.result.pr_url, null)
})

test('a pre-existing pull request is reported as such', async () => {
  const r = await exec([['ship:', () => fx.ship({ pr_existing: true })]])
  assert.equal(r.result.status, 'shipped')
  assert.equal(r.result.pr_preexisting, true)
})

// -----------------------------------------------------------------------------
// Limits, budget and hard errors
// -----------------------------------------------------------------------------
test('limits are read from args, clamped and defaulted', async () => {
  const r = await exec([['test:', () => fx.testFail()]], { limits: { debug: 1, bogus: 5, review: 'x' } })
  assert.equal(count(r.labels, 'debug:'), 1)
  assert.equal(r.result.stopped_at_step, 9)
})

test('a nearly spent token budget stops the run cleanly', async () => {
  let spent = 0
  const budget = { total: 100000, spent: () => spent, remaining: () => 100000 - spent }
  const r = await exec([['build:', () => { spent = 90000; return fx.build() }]], {}, { budget })
  assert.equal(r.result.status, 'escalated')
  assert.ok(r.result.reason.includes('token budget'))
  assert.ok(!has(r.labels, 'commit'))
})

test('a runtime cap error ends the run as escalated instead of throwing', async () => {
  const err = Object.assign(new Error('cap'), { name: 'WorkflowAgentCapError' })
  const r = await exec([['build:', () => err]])
  assert.equal(r.result.status, 'escalated')
  assert.ok(r.result.reason.includes('hard limit'))
})

test('an ordinary agent exception is recorded and retried like a null result', async () => {
  const r = await exec([['analyse', (c, x) => (x.count('analyse') === 1 ? new Error('network blip') : undefined)]])
  assert.equal(r.result.status, 'shipped')
  assert.ok(r.result.degraded.some(d => d.includes('network blip')))
})

test('every result carries the honesty fields', async () => {
  for (const rules of [[], [['ship:', () => null]], [['analyse', () => null]]]) {
    const { result } = await exec(rules)
    for (const k of ['status', 'artefacts', 'partial', 'total_restarts', 'degraded', 'caveats', 'version', 'branch']) {
      assert.ok(k in result, k + ' missing from ' + result.status)
    }
  }
})

// -----------------------------------------------------------------------------
// Documentation stays in step with the code
// -----------------------------------------------------------------------------
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8')

test('every status the workflow can return is handled in SKILL.md', () => {
  const { src } = loadWorkflow()
  const code = src.replace(/\/\/.*$/gm, '')
  const found = new Set([...code.matchAll(/(?:finish|stop)\('([a-z_]+)'/g)].map(m => m[1]))
  found.add('shipped')
  found.add('shipped_no_pr')
  const skill = read('SKILL.md')
  for (const s of found) assert.ok(skill.includes('`' + s + '`'), 'SKILL.md does not handle status ' + s)
})

test('SKILL.md launches a copy of the script from the run directory, not from the skill folder', () => {
  // The Workflow tool refuses a scriptPath outside the working directory.
  const skill = read('SKILL.md')
  assert.match(skill, /scriptPath: "<absolute path to \.claude\/runs\/<slug>\/implement-idea\.js>"/)
  assert.ok(skill.includes('.claude/runs/<slug>/implement-idea.js'), 'step 3 must copy the script into the run directory')
  assert.ok(!/scriptPath: "[^"]*skills\/implement/.test(skill), 'scriptPath must not point into the skill folder')
})

test('every specialist key and every flag is documented in the README', () => {
  const { src } = loadWorkflow()
  const block = src.slice(src.indexOf('const SPECIALISTS = ['), src.indexOf('const STAGE_SKILLS'))
  const keys = [...block.matchAll(/^\s{4}key: '([a-z-]+)', title:/gm)].map(m => m[1])
  assert.equal(keys.length, 7, 'found ' + keys.join(', '))
  const readme = read('README.md')
  for (const k of keys) assert.ok(readme.includes('`' + k + '`'), 'README does not mention specialist ' + k)
  for (const f of ['--gate-plan', '--stop-before-ship', '--no-claude-md', '--specialists']) assert.ok(readme.includes(f), 'README does not mention ' + f)
  assert.ok(read('SKILL.md').includes('--specialists'))
})
