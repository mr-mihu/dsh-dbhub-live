#!/usr/bin/env node
// Print the newest published @deepseek-ai/dsh version (including prereleases).
// Used by the scheduled Release matrix workflow to test ONLY the newest host
// version and to key its "already checked this commit + version" cache marker.
import fs from 'node:fs'
import path from 'node:path'
import { run } from './lib/proc.mjs'
import { cliEnv, npmInvocation } from './lib/cli-install.mjs'
import { compareVersions } from './lib/semver.mjs'
import { CACHE_DIR, ensureDir } from './lib/util.mjs'

const logFile = path.join(CACHE_DIR, 'latest-dsh.log')
ensureDir(CACHE_DIR)
const { cmd, args } = npmInvocation(['view', '@deepseek-ai/dsh', 'versions', '--json'])
const result = await run(cmd, args, {
  env: cliEnv(),
  logFile,
  timeoutMs: 120_000,
  label: 'npm view @deepseek-ai/dsh versions',
})
if (result.code !== 0) {
  console.error('failed to read @deepseek-ai/dsh versions from npm; see ' + logFile)
  process.exit(2)
}
let versions
try {
  const text = fs.readFileSync(logFile, 'utf8')
  // `run()` appends its own `[exit] code=…` framing after the command output;
  // cut that off first so the last `]` cannot be mistaken for the JSON array end.
  const exitAt = text.indexOf('\n[exit]')
  const body = exitAt === -1 ? text : text.slice(0, exitAt)
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  if (start === -1 || end <= start) throw new Error('versions JSON not found in npm output')
  versions = JSON.parse(body.slice(start, end + 1))
} catch (error) {
  console.error('could not parse @deepseek-ai/dsh versions: ' + error.message)
  process.exit(2)
}
// The product supports DSH >= 0.2.1 (prereleases included); ignore older
// versions on the registry (0.1.x / 0.2.0).
const usable = versions.filter((v) => compareVersions(v, '0.2.1-0') >= 0).sort(compareVersions)
if (!usable.length) {
  console.error('no supported @deepseek-ai/dsh version found')
  process.exit(2)
}
console.log(usable.at(-1))
