#!/usr/bin/env node
// Ensure a DSH version exists as a declared target in the CI workspace's
// matrix.json, without changing the committed matrix. The scheduled Release
// matrix workflow uses this so it can test a newly published DSH version the
// moment it appears, before the support matrix is updated by a human.
import fs from 'node:fs'
import { MATRIX_FILE } from './lib/matrix.mjs'

const version = process.argv[2]
if (!version) {
  console.error('usage: node release-test/ensure-latest-target.mjs <dsh-version>')
  process.exit(2)
}
const matrix = JSON.parse(fs.readFileSync(MATRIX_FILE, 'utf8'))
if (matrix.targets.some((t) => t.version === version)) {
  console.log(`${version} is already a declared target in matrix.json`)
  process.exit(0)
}
const template = [...matrix.targets].reverse().find((t) => t.tier === 'declared') ?? matrix.targets.at(-1)
if (!template) {
  console.error('matrix.json has no target to use as a template')
  process.exit(2)
}
const line = String(version).split('-')[0]
const target = {
  line,
  version,
  tier: template.tier,
  era: template.era,
  ui: template.ui,
  why: `CI 自动探测的最新 DSH 版本 ${version}（仅本次 latest 检查，不改仓库矩阵）`,
  expect: template.expect,
}
matrix.targets.push(target)
fs.writeFileSync(MATRIX_FILE, JSON.stringify(matrix, null, 2) + '\n')
console.log(`temporarily added ${version} to the CI workspace matrix for the latest-only check`)
