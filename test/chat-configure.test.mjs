// Conversation-first dbhub_configure:
//   * the model may pass a password / a full connection string the USER already
//     gave in the conversation (password / dsn), and they never come back in
//     the receipt;
//   * missing fields come back as `missing` so the model can ask only for the
//     gaps — no "full DSN vs fields vs scan" mode dialog;
//   * a complete candidate is saved even when the dbhub runtime is not installed
//     yet (the first query will ask for the one-time install authorization);
//   * changing only the database reuses the existing password.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-dbhub-chatcfg-'))
process.env.DSH_HOME = home

const cfg = await import('../lib/config.mjs')
const state = await import('../lib/state.mjs')
const { currentT } = await import('../lib/i18n.mjs')
const { registerCoreTools } = await import('../lib/tools.mjs?chatcfg=' + Date.now())

const WS_MISSING = 'D:/work/chatcfg-missing'
const WS_JDBC = 'D:/work/chatcfg-jdbc'
const WS_URL = 'D:/work/chatcfg-url'
const WS_AUTH = 'D:/work/chatcfg-auth'
const WS_SWITCH = 'D:/work/chatcfg-switch'
const WS_RUNTIME = 'D:/work/chatcfg-runtime'
const REGISTRY = [
  { path: WS_MISSING, title: 'missing' },
  { path: WS_JDBC, title: 'jdbc' },
  { path: WS_URL, title: 'url' },
  { path: WS_AUTH, title: 'auth' },
  { path: WS_SWITCH, title: 'switch' },
  { path: WS_RUNTIME, title: 'runtime' },
]

const SECRET = 'secret.pw'
const JDBC = 'jdbc:mysql://198.51.100.7:3306/test?user=root&password=' + SECRET
const URL = 'mysql://198.51.100.7:3306/test'

function failHandle() {
  return {
    stdin: { write() {} },
    stdout: { on() {} },
    stderr: { on() {} },
    done: Promise.resolve({ exitCode: 1 }),
    terminate() {},
    waitForExit: async () => ({ exitCode: 1 }),
  }
}

// One fake dbhub per probe. `--dsn` carries the effective password the host
// built; only the DSN with the expected password is accepted.
function okHandle(argv) {
  const at = argv.indexOf('--dsn')
  const dsn = at >= 0 ? String(argv[at + 1] || '') : ''
  const good = dsn.includes(SECRET)
  let onData = null
  return {
    stdin: {
      write(chunk) {
        let req
        try { req = JSON.parse(String(chunk)) } catch (e) { return }
        const result = req.method === 'tools/call'
          ? (good
              ? { content: [{ type: 'text', text: 'ok' }] }
              : { isError: true, content: [{ type: 'text', text: "Access denied for user 'root'@'localhost' (using password: YES)" }] })
          : {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'fake-dbhub', version: '2.2.0' },
            }
        queueMicrotask(() => {
          if (onData) onData(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n')
        })
      },
    },
    stdout: { on(event, handler) { if (event === 'data') onData = handler } },
    stderr: { on() {} },
    done: new Promise(() => {}),
    terminate() {},
    waitForExit: async () => ({ exitCode: 0 }),
  }
}

function makeSubprocess({ missingRuntime = false } = {}) {
  return {
    resolveExecutable: async (name) => {
      if (missingRuntime) throw new Error('not installed: ' + name)
      return '/nonexistent/' + name
    },
    spawn: ({ argv }) => {
      const head = String((argv && argv[0]) || '')
      return head.includes('dbhub') ? okHandle(argv) : failHandle()
    },
  }
}

const dialogs = []
const fakeQuestions = {
  ask: async (params) => {
    dialogs.push(params)
    return { answers: [] }
  },
}
let captured = {}
const ctx = {
  tools: { register: (def) => { captured[def.name] = def; return () => {} } },
  get: (name) => {
    if (name === 'userQuestions') return fakeQuestions
    if (name === 'workspaceRegistry') return { list: async () => REGISTRY }
    return undefined
  },
  inject: () => {},
}
const execFor = (wsPath) => ({ agent: { session: { header: { cwd: wsPath } } }, signal: undefined })

function configure(args, wsPath) {
  return captured.dbhub_configure.execute(args, execFor(wsPath))
}
const rowsOf = (wsPath) => cfg.listWorkspaceEnvironments(cfg.store).filter((r) => r.wsPath === wsPath)

// ── pure parser ────────────────────────────────────────────────────────────
test('parseConnectionInput understands URL, JDBC and sqlite forms', () => {
  const jdbc = cfg.parseConnectionInput(JDBC)
  assert.deepEqual(jdbc, {
    type: 'mysql', host: '198.51.100.7', port: '3306', database: 'test', user: 'root', password: SECRET,
  })
  assert.deepEqual(cfg.parseConnectionInput('jdbc:postgresql://u:p%40x@h:5432/db'), { // desensitize:allow
    type: 'postgres', host: 'h', port: '5432', database: 'db', user: 'u', password: 'p@x',
  })
  const bare = cfg.parseConnectionInput(URL)
  assert.equal(bare.user, '')
  assert.equal(bare.password, '')
  assert.equal(cfg.parseConnectionInput('sqlite:///C:/data/x.db').host, 'C:/data/x.db')
  const mssql = cfg.parseConnectionInput('jdbc:sqlserver://h:1433;databaseName=db;user=sa;password=pw')
  assert.equal(mssql.type, 'sqlserver')
  assert.equal(mssql.database, 'db')
  assert.equal(mssql.password, 'pw')
  // Unknown / property-style strings are refused, never blindly forwarded.
  assert.equal(cfg.parseConnectionInput('not-a-dsn'), null)
  assert.equal(cfg.parseConnectionInput('Server=h;Database=x;User Id=u;Password=p'), null)
})

test('a complete candidate is saved when the runtime is not installed yet', async () => {
  // Must run before any successful probe: resolveDbhubExe caches a found exe.
  captured = {}
  registerCoreTools(ctx, makeSubprocess({ missingRuntime: true }))
  dialogs.length = 0

  const res = await configure(
    { type: 'mysql', host: '198.51.100.7', port: '3306', database: 'test', user: 'root', password: SECRET },
    WS_RUNTIME,
  )

  assert.equal(res.ok, true, res.text)
  assert.ok(res.text.includes(currentT('result.runtimeMissingAfterSave')), res.text)
  assert.equal(rowsOf(WS_RUNTIME).length, 1, 'complete facts are persisted despite the missing runtime')
  assert.equal(rowsOf(WS_RUNTIME)[0].env, 'default')
  assert.equal(dialogs.length, 0, 'missing runtime must not open a mode-selection dialog')
  assert.equal(res.text.includes(SECRET), false, 'the receipt never echoes the supplied password')
})

test('missing fields are returned to the model; blank database/account stays missing', async () => {
  captured = {}
  registerCoreTools(ctx, makeSubprocess())
  dialogs.length = 0

  const first = await configure(
    { host: '198.51.100.7', port: '3306', user: 'root', password: SECRET },
    WS_MISSING,
  )
  assert.equal(first.ok, false)
  assert.deepEqual(first.missing, ['type', 'database'])
  assert.equal(dialogs.length, 0, 'no mode dialog: the model asks the user')
  assert.match(first.text, /数据库类型/)
  assert.match(first.text, /数据库名/)
  assert.equal(first.text.includes('输入完整 DSN'), false)
  assert.equal(rowsOf(WS_MISSING).length, 0)

  const second = await configure({ type: 'mysql', host: '198.51.100.7', port: '3306', user: 'root', password: SECRET }, WS_MISSING)
  assert.deepEqual(second.missing, ['database'], 'the type is no longer asked for')

  // database:"" is NOT "use the default database": dbhub's MySQL DSN needs a
  // real database name. It remains missing instead of being tried & rejected.
  const third = await configure(
    { type: 'mysql', host: '198.51.100.7', port: '3306', user: 'root', password: SECRET, database: '' },
    WS_MISSING,
  )
  assert.equal(third.ok, false)
  assert.deepEqual(third.missing, ['database'])
  assert.match(third.text, /数据库名必须向用户要一个真实库名/)
  assert.equal(third.text.includes('留空（使用默认库）'), false)
  assert.equal(rowsOf(WS_MISSING).length, 0)

  // user:"" is equally not "keep the current value / empty account".
  const blankUser = await configure(
    { type: 'mysql', host: '198.51.100.7', port: '3306', database: 'test', user: '', password: SECRET },
    WS_MISSING,
  )
  assert.equal(blankUser.ok, false)
  assert.deepEqual(blankUser.missing, ['user'])
  assert.equal(rowsOf(WS_MISSING).length, 0)

  const fourth = await configure(
    { type: 'mysql', host: '198.51.100.7', port: '3306', user: 'root', password: SECRET, database: 'test' },
    WS_MISSING,
  )
  assert.equal(fourth.ok, true, fourth.text)
  const row = rowsOf(WS_MISSING)[0]
  assert.ok(row, 'the connection is saved after the missing field is answered')
  assert.equal(row.dsn.endsWith('/test'), true, 'the real database is stored')
  assert.equal(dialogs.length, 0)
})

test('a full JDBC string with user/password configures directly, with no dialog', async () => {
  dialogs.length = 0
  const res = await configure({ dsn: JDBC }, WS_JDBC)

  assert.equal(res.ok, true, res.text)
  assert.equal(dialogs.length, 0)
  const rows = rowsOf(WS_JDBC)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].env, 'default')
  assert.equal(res.text.includes(SECRET), false)
  assert.equal(res.text.includes(JDBC), false)
  assert.ok(res.text.includes(currentT('result.savedProbeOk')), res.text)
})

test('a bare mysql URL asks only for the missing account, then accepts the password', async () => {
  dialogs.length = 0
  const first = await configure({ dsn: URL }, WS_URL)
  assert.equal(first.ok, false)
  assert.deepEqual(first.missing, ['user'])
  assert.equal(first.text.includes('密码'), true, 'the reply mentions the optional password before calling again')
  assert.equal(dialogs.length, 0)
  assert.equal(rowsOf(WS_URL).length, 0)

  const second = await configure({ dsn: URL, user: 'root', password: SECRET }, WS_URL)
  assert.equal(second.ok, true, second.text)
  assert.equal(dialogs.length, 0)
  assert.equal(rowsOf(WS_URL).length, 1)
  assert.equal(second.text.includes(SECRET), false)
})

test('an auth failure without a password returns missing: password instead of a dialog', async () => {
  dialogs.length = 0
  const args = { type: 'mysql', host: '198.51.100.8', port: '3306', database: 'test', user: 'root' }
  const first = await configure(args, WS_AUTH)
  assert.equal(first.ok, false)
  assert.deepEqual(first.missing, ['password'])
  assert.match(first.text, /Access denied/)
  assert.equal(dialogs.length, 0)
  assert.equal(rowsOf(WS_AUTH).length, 0, 'the failed candidate is not saved')

  const second = await configure({ ...args, password: SECRET }, WS_AUTH)
  assert.equal(second.ok, true, second.text)
  assert.equal(rowsOf(WS_AUTH).length, 1)
  assert.equal(dialogs.length, 0)
  assert.equal(second.text.includes(SECRET), false)
})

test('changing only the database reuses the existing password (no re-entry)', async () => {
  dialogs.length = 0
  const first = await configure(
    { type: 'mysql', host: '198.51.100.9', port: '3306', database: 'test', user: 'root', password: SECRET },
    WS_SWITCH,
  )
  assert.equal(first.ok, true, first.text)

  const switched = await configure({ database: 'analytics' }, WS_SWITCH)
  assert.equal(switched.ok, true, switched.text)
  assert.equal(dialogs.length, 0)
  const rows = rowsOf(WS_SWITCH)
  assert.equal(rows.length, 1, 'the same environment is updated, not duplicated')
  assert.equal(rows[0].dsn.endsWith('/analytics'), true, 'the new database is stored')
  assert.equal(rows[0].dsn.includes(SECRET), true, 'the existing password follows the same account/server')
  assert.equal(switched.text.includes(SECRET), false)
})

test.before(() => {
  if (!state.isEnabled()) state.setEnabled(true)
  cfg.resetAutoDsnCache()
})

test.after(() => {
  rmSync(home, { recursive: true, force: true })
})
