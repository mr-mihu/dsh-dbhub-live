// Regression guard for the Host entry's Cordis service injection.
//
// DSH 0.4.0-alpha.2 moved the official Timer service key from `timer` to
// `std:timer` (`ctx.timer` -> `ctx.std.timer`). A plugin that still declares
// `inject: ['timer']` never activates on 0.4.x hosts — it stays pending waiting
// for a service that no longer exists; declaring `std:timer` instead would
// leave it pending on the earlier hosts we still support (0.2.x / 0.3.x).
// This plugin uses plain global setTimeout/clearTimeout for its own budgets
// and never reads the Timer service, so the dependency must simply be absent.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIB = join(ROOT, 'lib')
const indexSource = readFileSync(join(LIB, 'index.mjs'), 'utf8')

// Drop whole-line comments without touching strings or regex literals (a
// blanket comment-stripping regex eats `/*` sequences inside patterns).
function codeOnly(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n')
}

function topLevelInject() {
  const match = /^export\s+const\s+inject\s*=\s*\[([^\]]*)\]/m.exec(codeOnly(indexSource))
  assert.ok(match, 'lib/index.mjs declares a top-level inject array')
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
}

test('host entry injects only the services it uses (no timer / std:timer)', () => {
  const inject = topLevelInject()
  assert.deepEqual(inject, ['tools'])
  assert.ok(!inject.includes('timer'), 'the removed `timer` service key must not be injected')
  assert.ok(!inject.includes('std:timer'), 'the Timer service is unused; injecting it would break older hosts')
})

test('host modules never read the Timer service through old or new keys', () => {
  const files = readdirSync(LIB).filter((name) => name.endsWith('.mjs'))
  const forbidden = [
    /\bctx\.timer\b/,
    /\bctx\.std\s*\.\s*timer\b/,
    /\bctx\.get\(\s*['"](?:std:)?timer['"]\s*\)/,
    /\binject\s*=\s*\[[^\]]*['"](?:std:)?timer['"]/,
  ]
  for (const name of files) {
    const code = codeOnly(readFileSync(join(LIB, name), 'utf8'))
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(code), `${name} matches forbidden Timer-service usage ${pattern}`)
    }
  }
})
