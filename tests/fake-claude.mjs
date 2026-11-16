#!/usr/bin/env node
// A stand-in for the `claude` CLI, used only by tests/installer.test.mjs.
// It implements just the three documented subcommands the installers use and logs every call.
//
//   FAKE_CLAUDE_LOG            file that receives one line per invocation
//   FAKE_CLAUDE_INSTALLED      comma separated plugin ids that `plugin list --json` reports
//   FAKE_CLAUDE_LIST_FAILS     any value: `plugin list` exits 1
//   FAKE_CLAUDE_FAIL_MARKET    comma separated marketplace sources whose `marketplace add` fails
//   FAKE_CLAUDE_FAIL_INSTALL   comma separated plugin names whose `install` fails

import { appendFileSync } from 'node:fs'

const args = process.argv.slice(2)
const env = process.env
const list = (k) => (env[k] || '').split(',').map(s => s.trim()).filter(Boolean)

if (env.FAKE_CLAUDE_LOG) appendFileSync(env.FAKE_CLAUDE_LOG, args.join(' ') + '\n')

const [cmd, sub, third] = args

if (cmd === 'plugin' && sub === 'list') {
  if (env.FAKE_CLAUDE_LIST_FAILS) { console.error('simulated failure'); process.exit(1) }
  const rows = list('FAKE_CLAUDE_INSTALLED').map(id => ({ id, version: '1.0.0', scope: 'user', enabled: true, installPath: '/x' }))
  console.log(JSON.stringify(rows, null, 2))
  process.exit(0)
}

if (cmd === 'plugin' && sub === 'marketplace' && third === 'add') {
  if (list('FAKE_CLAUDE_FAIL_MARKET').includes(args[3])) { console.error('Invalid marketplace source format.'); process.exit(1) }
  console.log('Successfully added marketplace: ' + args[3])
  process.exit(0)
}

if (cmd === 'plugin' && sub === 'install') {
  const name = String(args[2]).split('@')[0]
  if (list('FAKE_CLAUDE_FAIL_INSTALL').includes(name)) { console.error('Plugin "' + args[2] + '" not found'); process.exit(1) }
  console.log('Successfully installed plugin: ' + args[2] + ' (scope: user)')
  process.exit(0)
}

console.error('fake claude: unsupported arguments: ' + args.join(' '))
process.exit(64)
