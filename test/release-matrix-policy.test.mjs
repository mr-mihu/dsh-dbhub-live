// Policy checks for the support-matrix rows (2026-12-31 policy).
//
// Historical lines (<= 0.3.x) are represented by the newest supported 0.3.x
// build only. From 0.4.0 on every prerelease build is its own target and keeps
// its own evidence; only the title normalizes once a newer version number
// exists. When an older line is merged later, alpha/dev builds merge into rc.
//
// Fixtures are synthetic version strings; no real machine or database identity
// is involved.

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMatrix, validateMatrix, versionTitle } from '../release-test/lib/matrix.mjs'

const matrix = loadMatrix()
const declared = matrix.targets.filter((t) => t.tier === 'declared')
const build = (version, line) => ({ ...declared.find((t) => t.line === line), version, line })

test('historical lines are represented by the newest supported 0.3.x build', () => {
  const builds = declared.filter((t) => t.line === '0.3.0').map((t) => t.version)
  assert.deepEqual(builds, ['0.3.0-rc.5'], 'old lines keep only the latest supported 0.3.x build')
  assert.ok(!declared.some((t) => t.line.startsWith('0.2.')), 'old 0.2.x lines are not re-run every release')
  validateMatrix(matrix)
})

test('0.4.0 keeps every prerelease build as a separate declared target', () => {
  const builds = declared.filter((t) => t.line === '0.4.0').map((t) => t.version)
  assert.deepEqual(builds, [
    '0.4.0-alpha.1',
    '0.4.0-alpha.2',
    '0.4.0-alpha.3',
    '0.4.0-rc.1',
    '0.4.0-rc.2',
  ])
  assert.ok(declared.some((t) => t.version === '0.4.1-alpha.1'), 'the newest line keeps its full build title')
  assert.equal(new Set(builds).size, builds.length, 'no duplicate builds')
  validateMatrix(matrix)
})

test('titles keep the exact build until a newer version line exists', () => {
  const rc1 = build('0.4.0-rc.1', '0.4.0')
  const rc2 = build('0.4.0-rc.2', '0.4.0')
  const only040 = declared.filter((t) => t.line === '0.4.0')
  assert.equal(versionTitle(rc1, only040), '0.4.0-rc.1')
  assert.equal(versionTitle(rc2, only040), '0.4.0-rc.2')

  const next = build('0.4.1-alpha.1', '0.4.1')
  const withNext = [...only040, next]
  assert.equal(versionTitle(rc1, withNext), '0.4.0')
  assert.equal(versionTitle(rc2, withNext), '0.4.0')
  assert.equal(versionTitle(next, withNext), '0.4.1-alpha.1')

  // The real matrix already contains 0.4.1-alpha.1, so the 0.4.0 rows render
  // under their normalized title while their tested builds stay exact.
  assert.equal(versionTitle(rc1, declared), '0.4.0')
  assert.equal(versionTitle(rc2, declared), '0.4.0')
  assert.equal(versionTitle(build('0.3.0-rc.5', '0.3.0'), declared), '0.3.0')
})

test('an old line merged to rc still validates', () => {
  const clone = structuredClone(matrix)
  const rc = clone.targets.find((t) => t.version === '0.4.0-rc.2')
  rc.version = '0.4.1-alpha.2'
  rc.line = '0.4.1'
  assert.doesNotThrow(() => validateMatrix(clone))
})

test('targets below the supported minimum 0.2.1 are still rejected', () => {
  const clone = structuredClone(matrix)
  const legacy = clone.targets.find((t) => t.line === '0.3.0')
  clone.targets.push({ ...legacy, version: '0.2.0-rc.2', line: '0.2.0' })
  assert.throws(() => validateMatrix(clone), /below the supported minimum 0\.2\.1/)
})
