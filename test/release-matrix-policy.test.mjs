// Policy checks for the 0.3.x support-matrix rows.
//
// 0.2.x may collapse to one newest build per version number. From 0.3.0 on,
// every prerelease build is its own target and evidence row; only the title
// normalizes (to 0.3.0) once a newer version number exists, the rc detail stays.
//
// Fixtures are synthetic version strings; no real machine or database identity
// is involved.

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadMatrix, validateMatrix, versionTitle } from '../release-test/lib/matrix.mjs'

const matrix = loadMatrix()
const declared = matrix.targets.filter((t) => t.tier === 'declared')
const build = (version, line) => ({ ...declared.find((t) => t.line === line), version, line })

test('0.3.0 keeps rc.1 and rc.2 as separate declared builds', () => {
  const builds = declared.filter((t) => t.line === '0.3.0').map((t) => t.version)
  assert.ok(builds.includes('0.3.0-rc.1'), '0.3.0-rc.1 must stay a separate target')
  assert.ok(builds.includes('0.3.0-rc.2'), '0.3.0-rc.2 must stay a separate target')
  assert.ok(builds.length >= 2)
  assert.equal(new Set(builds).size, builds.length, 'no duplicate builds')
  validateMatrix(matrix)
})

test('0.3.x title keeps the exact build until a newer version line exists', () => {
  const rc1 = build('0.3.0-rc.1', '0.3.0')
  const rc2 = build('0.3.0-rc.2', '0.3.0')
  const only030 = declared.filter((t) => t.line === '0.3.0')
  assert.equal(versionTitle(rc1, only030), '0.3.0-rc.1')
  assert.equal(versionTitle(rc2, only030), '0.3.0-rc.2')

  const next = build('0.3.1-rc.1', '0.3.1')
  const withNext = [...only030, next]
  assert.equal(versionTitle(rc1, withNext), '0.3.0')
  assert.equal(versionTitle(rc2, withNext), '0.3.0')
  assert.equal(versionTitle(next, withNext), '0.3.1-rc.1')
  // The title changed; the exact tested build did not.
  assert.equal(rc1.version, '0.3.0-rc.1')
  assert.equal(rc2.version, '0.3.0-rc.2')

  // The real matrix already contains a newer line (0.4.0), so the 0.3.0
  // rows render under their normalized title while their tested builds stay
  // exact in the "tested build" column.
  assert.ok(declared.some((t) => t.line === '0.4.0'))
  assert.equal(versionTitle(rc1, declared), '0.3.0')
  assert.equal(versionTitle(rc2, declared), '0.3.0')
})

test('legacy 0.2.x still allows only one target per version number', () => {
  const clone = structuredClone(matrix)
  const legacy = clone.targets.find((t) => t.line === '0.2.1')
  clone.targets.push({ ...legacy, version: '0.2.1-rc.4' })
  assert.throws(
    () => validateMatrix(clone),
    /below 0\.3\.0 there is one target per version number/,
  )
})

test('0.3.x allows multiple targets on one version line', () => {
  const clone = structuredClone(matrix)
  const builds = clone.targets.filter((t) => t.line === '0.3.0')
  assert.ok(builds.length >= 2)
  assert.equal(new Set(builds.map((t) => t.version)).size, builds.length)
  assert.doesNotThrow(() => validateMatrix(clone))
})
