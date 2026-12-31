// Regression guard for DSH 0.4.0-alpha.1's workspace storage version 3.
//
// Before v3 a workspace record carried `path` directly. In v3 the workspace
// only has `defaultEnvironmentId`, and the directory lives in the environments
// table under `resources` (the first directory is the main one). Reading the
// old `workspace.path` made every workspace disappear from the dbhub card even
// though credentials.json was intact. Both the live registry (via
// `registry.environments.mainDirectory(id)`) and the durable workspace.json
// fallback must resolve the directory; the legacy v2 shape must keep working.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-dbhub-ws-v3-'))
process.env.DSH_HOME = home
mkdirSync(join(home, 'storages'), { recursive: true })
writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
  version: 3,
  tables: {
    workspaces: {
      w1: { title: 'App', defaultEnvironmentId: 'env-app' },
      w2: { title: 'Other', defaultEnvironmentId: 'env-other' },
    },
    environments: {
      'env-app': { resources: [{ kind: 'dir', path: 'C:\\ws\\app' }] },
      'env-other': {
        resources: [
          { kind: 'file', path: 'C:\\ws\\ignored.txt' },
          { kind: 'dir', path: 'C:\\ws\\other' },
        ],
      },
    },
  },
}, null, 2))

const cfg = await import('../lib/config.mjs')
const mcp = await import('../lib/mcp.mjs')

test.after(() => {
  rmSync(home, { recursive: true, force: true })
})

test('workspace.json v3 fallback resolves the default environment main directory', async () => {
  const list = await cfg.listWorkspaces({ get: () => undefined })
  assert.deepEqual(
    list.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'C:\\ws\\app', title: 'App' },
      { path: 'C:\\ws\\other', title: 'Other' },
    ],
  )
})

test('live registry v3 resolves directories through environments.mainDirectory', async () => {
  const ctx = {
    get: (name) => name === 'workspaceRegistry'
      ? {
          list: async () => [{ title: 'Live', defaultEnvironmentId: 'e1' }],
          environments: { mainDirectory: (id) => (id === 'e1' ? 'C:\\ws\\live' : undefined) },
        }
      : undefined,
  }
  assert.deepEqual(await cfg.listWorkspaces(ctx), [{ path: 'C:\\ws\\live', title: 'Live' }])
})

test('legacy v2 registry shape and path field still work', async () => {
  const ctx = {
    get: (name) => name === 'workspaceRegistry'
      ? { list: async () => [{ title: 'Old', path: 'C:\\ws\\old' }] }
      : undefined,
  }
  assert.deepEqual(await cfg.listWorkspaces(ctx), [{ path: 'C:\\ws\\old', title: 'Old' }])
})

test('v3 workspaces resolve stored connections by the same path', async () => {
  cfg.store['C:\\ws\\app'] = {
    environments: { prod: { dsn: 'mysql://u:p@127.0.0.1:3306/app', source: 'user' } },
  }
  const ctx = { get: () => undefined }
  const subprocess = { resolveExecutable: async () => { throw new Error('no mise') } }
  const id = mcp.sourceIdOf({ title: 'App', wsPath: 'C:\\ws\\app', env: 'prod' })
  const hit = await mcp.resolveSource(ctx, subprocess, id)
  assert.ok(hit && !hit.ambiguous, 'the v3 workspace path must still resolve its stored connection')
  assert.equal(hit.row.wsPath, 'C:\\ws\\app')
  assert.equal(hit.row.env, 'prod')
})
