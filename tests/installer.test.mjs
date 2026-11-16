// Run with:  node --test tests/*.test.mjs
// Drives install.ps1 (on Windows) and install.sh (where bash exists) against a stand-in claude CLI.
// These tests prove the installers' LOGIC: what they report, what they refuse to do without
// confirmation, and how they handle failures. They do not prove the real `claude` CLI accepts the
// commands; that behaviour comes from its documentation.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT } from './harness.mjs'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const FAKE = path.join(here, 'fake-claude.mjs')
const fwd = (p) => p.replace(/\\/g, '/')

const hasBash = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0
const shells = []
if (process.platform === 'win32') shells.push('powershell')
if (hasBash) shells.push('bash')

const registryText = readFileSync(path.join(ROOT, 'specialist-plugins.txt'), 'utf8')
const registry = registryText.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).map(l => {
  const p = l.split('|').map(s => s.trim())
  return { plugin: p[0], market: p[1], source: p[2], skills: p[3].split(/\s+/).filter(Boolean) }
})
const real = registry.filter(r => r.plugin !== '@builtin')

// ----------------------------------------------------------------------------- registry vs workflow
test('the registry file covers every skill the workflow tries to use', () => {
  const src = readFileSync(path.join(ROOT, 'implement-idea.js'), 'utf8')
  const named = new Set()
  for (const m of src.matchAll(/skills:\s*\[([^\]]*)\]/g)) for (const s of m[1].matchAll(/'([a-z0-9-]+)'/g)) named.add(s[1])
  assert.ok(named.size >= 30, 'found only ' + named.size + ' skill names')
  const provided = new Set(registry.flatMap(r => r.skills))
  const missing = [...named].filter(n => !provided.has(n))
  assert.deepEqual(missing, [], 'skills named in implement-idea.js but absent from specialist-plugins.txt')
})

test('every registry line is well formed', () => {
  assert.ok(real.length >= 4)
  for (const r of real) {
    assert.ok(/^[a-z0-9-]+$/.test(r.plugin), r.plugin)
    assert.ok(/^[a-z0-9-]+$/.test(r.market), r.plugin + ' marketplace')
    assert.ok(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(r.source), r.plugin + ' source must be owner/repo')
    assert.ok(r.skills.length > 0, r.plugin + ' lists no skills')
  }
  assert.ok(registry.some(r => r.plugin === '@builtin' && r.skills.includes('simplify')))
  const names = real.map(r => r.plugin)
  assert.equal(new Set(names).size, names.length, 'duplicate plugin')
})

// ----------------------------------------------------------------------------- harness
function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'impl-inst-'))
  const home = path.join(dir, 'home')
  mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true })
  writeFileSync(path.join(dir, 'claude.cmd'), '@echo off\r\nnode "' + FAKE + '" %*\r\n')
  writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\nexec node "' + fwd(FAKE) + '" "$@"\n')
  try { chmodSync(path.join(dir, 'claude'), 0o755) } catch { /* not supported on this fs */ }
  return { dir, home, log: path.join(dir, 'calls.log'), target: path.join(dir, 'skills', 'implement'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const ALL_BUT_FRONTEND = 'engineering-skills@synced,engineering-advanced-skills@claude-code-skills,product-skills@claude-code-skills,karpathy-coder@claude-code-skills'

// `plugins` are written the way claude.ai-synced plugins are laid out on disk; `clones` the way a
// marketplace clone is (every plugin on offer has a plugin.json there, installed or not).
function run(shell, env, { install = false, yes = false, cli = 'fake', plugins, clones } = {}) {
  const s = setup()
  const fake = shell === 'powershell' ? path.join(s.dir, 'claude.cmd') : fwd(path.join(s.dir, 'claude'))
  const cliArg = cli === 'fake' ? fake : cli === 'bogus' ? path.join(s.dir, 'does-not-exist', 'claude') : null
  const manifest = (rel, name) => {
    const d = path.join(s.home, '.claude', 'plugins', rel, name, '.claude-plugin')
    mkdirSync(d, { recursive: true })
    writeFileSync(path.join(d, 'plugin.json'), JSON.stringify({ name, version: '1' }))
  }
  for (const p of plugins || []) manifest(path.join('synced', 'abc'), p)
  for (const p of clones || []) manifest(path.join('marketplaces', 'some-market', 'plugins'), p)
  const e = Object.assign({}, process.env, { USERPROFILE: s.home, HOME: s.home, FAKE_CLAUDE_LOG: s.log }, env)
  let r
  if (shell === 'powershell') {
    const a = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'install.ps1'), '-Mode', 'Copy', '-Target', s.target]
    if (install) a.push('-InstallSpecialists')
    if (yes) a.push('-Yes')
    if (cliArg) a.push('-ClaudeCli', cliArg)
    r = spawnSync('powershell.exe', a, { encoding: 'utf8', env: e, input: '' })
  } else {
    const a = [path.join(ROOT, 'install.sh'), '--copy', '--target', fwd(s.target)]
    if (install) a.push('--install-specialists')
    if (yes) a.push('--yes')
    if (cliArg) a.push('--claude-cli', cliArg)
    r = spawnSync('bash', a, { encoding: 'utf8', env: e, input: '' })
  }
  const calls = existsSync(s.log) ? readFileSync(s.log, 'utf8').split(/\r?\n/).filter(Boolean) : []
  const out = (r.stdout || '') + (r.stderr || '')
  s.cleanup()
  return { status: r.status, out, calls, installs: calls.filter(c => c.startsWith('plugin install')), adds: calls.filter(c => c.startsWith('plugin marketplace add')) }
}

for (const shell of shells) {
  const t = (name, fn) => test(`[${shell}] ${name}`, fn)

  t('report only: lists what is missing, treats name@synced as installed, runs nothing else', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: ALL_BUT_FRONTEND })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /frontend-design\s+MISSING/)
    assert.match(r.out, /engineering-skills\s+installed/)
    assert.match(r.out, /built into Claude Code\s+ok\s+simplify security-review code-review/)
    assert.match(r.out, /\/plugin install frontend-design@claude-plugins-official/)
    assert.deepEqual(r.calls, ['plugin list --json'], 'report mode must only read')
  })

  t('report only: everything installed says so and prints no install commands', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: ALL_BUT_FRONTEND + ',frontend-design@claude-plugins-official' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /Every specialist skill is available/)
    assert.doesNotMatch(r.out, /\/plugin install/)
  })

  t('asking to install without a prompt-capable terminal and without --yes installs nothing', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: ALL_BUT_FRONTEND }, { install: true })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /About to install/)
    assert.match(r.out, /anthropics\/claude-plugins-official/)
    assert.match(r.out, /Not running interactively/)
    assert.equal(r.installs.length + r.adds.length, 0)
  })

  t('with confirmation it installs only what is missing, adding the marketplace first', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: ALL_BUT_FRONTEND }, { install: true, yes: true })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.calls, [
      'plugin list --json',
      'plugin marketplace add anthropics/claude-plugins-official',
      'plugin install frontend-design@claude-plugins-official'
    ])
    assert.match(r.out, /Restart Claude Code/)
  })

  t('from nothing it adds each marketplace once and installs every plugin', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '' }, { install: true, yes: true })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.adds.sort(), ['plugin marketplace add alirezarezvani/claude-skills', 'plugin marketplace add anthropics/claude-plugins-official'])
    assert.deepEqual(r.installs.sort(), real.map(x => `plugin install ${x.plugin}@${x.market}`).sort())
    const lastAdd = Math.max(...r.adds.map(a => r.calls.indexOf(a)))
    assert.ok(r.calls.findIndex(c => c.startsWith('plugin install')) > lastAdd, 'marketplaces are added before any install')
  })

  t('one failing install does not stop the rest, and is reported with a manual command and exit 2', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '', FAKE_CLAUDE_FAIL_INSTALL: 'engineering-advanced-skills' }, { install: true, yes: true })
    assert.equal(r.status, 2, r.out)
    assert.equal(r.installs.length, real.length, 'every plugin was still attempted')
    assert.match(r.out, /1 plugin\(s\) could not be installed: engineering-advanced-skills/)
    assert.match(r.out, /\/plugin install engineering-advanced-skills@claude-code-skills/)
    assert.doesNotMatch(r.out, /\/plugin install product-skills/, 'only the failed plugin gets a manual command')
  })

  t('a marketplace that cannot be added blocks only its own plugins', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '', FAKE_CLAUDE_FAIL_MARKET: 'alirezarezvani/claude-skills' }, { install: true, yes: true })
    assert.equal(r.status, 2, r.out)
    assert.deepEqual(r.installs, ['plugin install frontend-design@claude-plugins-official'])
    assert.match(r.out, /\/plugin marketplace add alirezarezvani\/claude-skills/)
  })

  t('no usable claude command: prints the manual commands, installs nothing, exits 2', () => {
    const r = run(shell, {}, { install: true, yes: true, cli: 'bogus' })
    assert.equal(r.status, 2, r.out)
    assert.match(r.out, /claude command was not found/)
    assert.match(r.out, /\/plugin marketplace add alirezarezvani\/claude-skills/)
    assert.match(r.out, /\/plugin install engineering-skills@claude-code-skills/)
    assert.equal(r.calls.length, 0)
  })

  t('no usable claude command in report-only mode is not an error', () => {
    const r = run(shell, {}, { cli: 'bogus' })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /MISSING/)
  })

  t('when the CLI cannot list plugins, installed plugins are found from their plugin.json files', () => {
    const r = run(shell, { FAKE_CLAUDE_LIST_FAILS: '1' }, { plugins: ['engineering-skills', 'engineering-advanced-skills', 'product-skills', 'karpathy-coder'] })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /engineering-skills\s+installed/)
    assert.match(r.out, /frontend-design\s+MISSING/)
    assert.doesNotMatch(r.out, /karpathy-coder\s+MISSING/)
  })

  // Seen on the real CLI (2.1.325): `plugin list --json` printed [] while four claude.ai-synced plugins were active.
  const SYNCED_FOUR = ['engineering-skills', 'engineering-advanced-skills', 'product-skills', 'karpathy-coder']

  t('a CLI that answers with an empty list still sees claude.ai-synced plugins on disk', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '' }, { plugins: SYNCED_FOUR })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /engineering-skills\s+installed/)
    assert.match(r.out, /karpathy-coder\s+installed/)
    assert.match(r.out, /frontend-design\s+MISSING/)
    assert.deepEqual(r.calls, ['plugin list --json'], 'the CLI was asked, and answered with nothing')
  })

  t('installing after an empty CLI list adds only what is truly missing, not the synced plugins', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '' }, { install: true, yes: true, plugins: SYNCED_FOUR })
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.calls, [
      'plugin list --json',
      'plugin marketplace add anthropics/claude-plugins-official',
      'plugin install frontend-design@claude-plugins-official'
    ])
  })

  t('plugins listed by the CLI and plugins synced from claude.ai are combined', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: 'karpathy-coder@claude-code-skills,frontend-design@claude-plugins-official' },
      { plugins: ['engineering-skills', 'engineering-advanced-skills', 'product-skills'] })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /Every specialist skill is available/)
  })

  t('plugin.json files inside a marketplace clone do not count as installed', () => {
    const r = run(shell, { FAKE_CLAUDE_LIST_FAILS: '1' }, { plugins: ['engineering-skills'], clones: ['product-skills', 'frontend-design'] })
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /engineering-skills\s+installed/)
    assert.match(r.out, /product-skills\s+MISSING/)
    assert.match(r.out, /frontend-design\s+MISSING/)
  })

  t('the specialist step never touches the skill install itself', () => {
    const r = run(shell, { FAKE_CLAUDE_INSTALLED: '', FAKE_CLAUDE_FAIL_INSTALL: 'engineering-skills' }, { install: true, yes: true })
    assert.match(r.out, /Install check passed: SKILL.md and implement-idea.js are in place/)
  })
}

test('at least one installer was exercised on this machine', () => {
  assert.ok(shells.length > 0, 'neither PowerShell (Windows) nor bash was available, so the installers were not tested')
})
