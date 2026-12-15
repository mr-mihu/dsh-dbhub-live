// dsh-dbhub-live: plugin-owned tools (never synced away by the server).
//
// Model contract: exactly FOUR constant declarations —
//   dbhub_configure      configure a workspace connection; may carry a password
//                        / full DSN the USER already pasted in this conversation
//                        (never echoed back; other secrets stay UI-only)
//   dbhub_list_sources   enumerate every registered connection source with
//                        METADATA ONLY (type/host/port/database) — no DSN, no
//                        username, no password ever crosses to the model
//   dbhub_execute_sql    run SQL on a source (one-shot process per call)
//   dbhub_search_objects search objects on a source (one-shot process)
// Every tool guards on the plugin's enable/disable toggle first, executes
// through runAdhoc (a fresh disposable dbhub per call), and labels results
// with host/port/database metadata — so execution is stateless, concurrent,
// fault-isolated and multi-instance safe.

import { readFileSync, statSync } from 'node:fs'
import {
  store, listWorkspaces, listWorkspaceEnvironments, resolveWorkspaceEnvs,
  connLabel, describeConn, dsnPassword, dsnUser,
  setWorkspaceEnv, setWorkspaceEnvOptions, renameWorkspaceEnv, normalizeEnvName, ENV_NAME_MAX,
  envNameTruncatesOntoExisting, parseMaxRows,
  normalizeSshOptions, sshProxyJumpHops,
  likelyAuthOrConnError, buildDsnFromParts, parseConnectionInput,
  emptyUserDenied, scrubSecrets, warnOnce,
  credentialsOf, resolveEnvSecrets, encryptSshSecrets, releaseSshSecrets,
  encryptDsnPassword, releaseDsnSecret,
} from './config.mjs'
import {
  coreDisposers, refreshToolCount, disabledMessage,
  collectSources, resolveSource, sourceIdOf,
} from './mcp.mjs'
import { runAdhoc, probeConnection, readOnlyViolation } from './adhoc.mjs'
import { resolveDbhubExe, installDbhub, DBHUB_INSTALL_SPEC } from './runtime.mjs'
import { exportFormatOf, resolveExportDir, writeExportFiles } from './export.mjs'
import { walkForCandidates, extractDsnCandidates, askUser, answerItemOf, sessionCwd } from './collect.mjs'
import { currentT } from './i18n.mjs'
import * as state from './state.mjs'
import * as options from './options.mjs'

function disabledReply() {
  return { ok: false, text: disabledMessage() }
}

// ── current-workspace resolution ──────────────────────────────────────────
//
// Every workspace owns its connections: the same database configured in two
// workspaces is TWO sources, not one shared connection. Acting on the wrong
// workspace is worse than asking, so this never falls back to "some other
// workspace" — an unresolvable target is reported back instead.

function normalizePath(p) {
  return String(p || '').trim().replace(/[\\/]+$/, '').toLowerCase()
}

/**
 * Resolve the CURRENT session workspace: an exact path match first, then the
 * longest registered workspace path that contains the session cwd.
 * @returns `{ workspaces, current, cwd }` (current may be undefined).
 */
async function currentWorkspace(ctx, exec) {
  const workspaces = await listWorkspaces(ctx)
  const cwd = sessionCwd(exec && exec.agent)
  if (!cwd) return { workspaces, current: undefined, cwd }
  const target = normalizePath(cwd)
  const exact = workspaces.find((w) => normalizePath(w.path) === target)
  if (exact) return { workspaces, current: exact, cwd }
  const containing = workspaces
    .filter((w) => target.startsWith(normalizePath(w.path) + '\\') || target.startsWith(normalizePath(w.path) + '/'))
    .sort((a, b) => b.path.length - a.path.length)[0]
  return { workspaces, current: containing, cwd }
}

/** Model-facing line for one ambiguous source candidate (metadata only). */
function candidateLine(c) {
  return currentT('result.candidateRow', { srcId: c.id, title: c.title, path: c.path, env: c.env })
}

/**
 * Model-facing options for the scan picker (`dbhub_configure` scan path).
 *
 * The label used to be `location → connLabel(dsn)`, and `connLabel` is metadata
 * ONLY (host/port/database). Two credentials for the same database — the common
 * ".env points at the pooled user, docker-compose at the owner" case — therefore
 * produced two IDENTICAL labels, so "use the prod one" could persist the dev DSN
 * while both the user and the model believed the choice was unambiguous. The
 * ordinal makes every option distinct; the credential marker says which of two
 * look-alikes actually carries a password (the other one will fail at connect
 * time). Neither reveals a secret: a boolean and metadata only.
 *
 * Pure; exported so the unit test can pin two same-database candidates apart.
 *
 * @param raw - `[{ rel, dsn, via }]` in walk order.
 * @returns `[{ label, description, dsn }]` (label doubles as the answer key).
 */
export function scanCandidateOptions(raw) {
  return (Array.isArray(raw) ? raw : []).map((c, i) => ({
    // The answer comes back as this exact label, so it must stay unique.
    label: currentT('result.scanPickRow', {
      n: String(i + 1),
      loc: String(c.rel || ''),
      conn: connLabel(c.dsn),
      cred: currentT(dsnPassword(c.dsn) ? 'result.credHasPassword' : 'result.credNoPassword'),
    }),
    description: '来源: ' + String(c.via || ''),
    dsn: c.dsn,
  }))
}

/** Shared ambiguity reply: never guess between look-alike workspaces. */
function ambiguousReply(ref, ambiguous) {
  return {
    ok: false,
    text: currentT('result.ambiguousSource', {
      src: String(ref || ''),
      list: ambiguous.map(candidateLine).join('\n'),
    }),
  }
}

/** List the workspaces so the model can name one instead of guessing. */
function workspaceListText(workspaces) {
  return workspaces.map((w) => '- ' + w.title + '（' + w.path + '）').join('\n')
}

// ── result row cap (global setting + per-call override) ───────────────────
//
// dbhub's own `max_rows` lives in the STATIC `[[tools]]` TOML generated for
// read-only / tunnelled environments, so it cannot express a per-call limit —
// and the plugin never sets it at all. The cap is therefore applied HERE, to the
// result text the plugin already holds: same behaviour for every spawn shape
// (plain `--dsn` and generated TOML alike), and a `maxRows` argument costs no
// extra dbhub configuration.
//
// There is exactly ONE configured cap (`options.defaultMaxRows`, 0 = unlimited);
// the per-environment `maxRows` of earlier builds is DEPRECATED and no longer
// consulted. A call's own `maxRows` still wins for that call only.
//
// The two functions below are pure and exported so the boundaries can be pinned
// by unit tests without spawning anything.

/**
 * The cap one call must use: the call's own `maxRows` when it is a usable
 * integer, otherwise the GLOBAL default (`options.defaultMaxRows`).
 *
 * An invalid OVERRIDE falls back to the default on purpose: a malformed argument
 * must never widen the limit the user configured, and it must not turn the call
 * into an error either. An invalid configured value is "unlimited" (see
 * `options.mjs`; the setting validator refuses it on save).
 * @returns 0 (no cap) or a positive integer.
 */
export function resolveRowCap(args, defaultMaxRows) {
  const stored = parseMaxRows(defaultMaxRows)
  const fallback = stored === undefined ? 0 : stored
  const raw = args && typeof args === 'object' ? args.maxRows : undefined
  // Omitted = "use the configured default"; an explicit 0 = "no cap this call".
  if (raw === undefined || raw === null) return fallback
  const override = parseMaxRows(raw)
  return override === undefined ? fallback : override
}

/**
 * Apply the row cap to one `dbhub_execute_sql` receipt.
 *
 * dbhub answers with JSON text shaped
 * `{"statements":[{"sql","rows":[…],"count":N, "truncated"?:true}], …}`. Every
 * statement whose `rows` array is LONGER than `cap` keeps its first `cap` rows
 * and gains `truncated: true` + `shown: cap`; `count` and every other field are
 * left exactly as dbhub wrote them, and the `rows` VALUES are never re-shaped
 * (only the array is sliced).
 *
 * A localized notice is PREPENDED as the receipt's FIRST line, so the model
 * cannot mistake a capped answer for a complete one and knows the per-call
 * `maxRows` argument exists.
 *
 * Deliberately FAIL-SOFT: anything that is not JSON, or whose shape differs from
 * the documented one, is returned VERBATIM — this pass must never turn a good
 * result into a broken one.
 *
 * @param text - the already-scrubbed receipt (header line + JSON body).
 * @param cap - positive integer; 0/invalid means "no capping".
 * @param translate - translator (defaults to `currentT`; injected by tests).
 * @returns the capped receipt, or the original text unchanged.
 */
export function capExecuteSqlText(text, cap, translate) {
  const t = typeof translate === 'function' ? translate : currentT
  const limit = parseMaxRows(cap)
  if (!limit) return text
  const parsed = parseExecuteSqlReceipt(text)
  if (!parsed) return text
  const notes = capStatements(parsed.statements, limit, t)
  if (notes.length === 0) return text
  const hint = t('result.rowsTruncated', {
    cap: String(limit),
    parts: notes.join(t('result.rowsTruncatedSep')),
  })
  return hint + '\n' + parsed.header + '\n' + JSON.stringify(parsed.body, null, 2)
}

/**
 * Split one `dbhub_execute_sql` receipt into its metadata header line and the
 * parsed JSON body. Pure; `null` means "this is not the documented shape" — and
 * every caller must then treat the receipt as untouchable (fail-soft), because a
 * partial rewrite would hand back a document dbhub never produced.
 * @returns `{ header, body }` or null.
 */
function parseExecuteSqlReceipt(text) {
  const raw = String(text === undefined || text === null ? '' : text)
  // The receipt starts with the metadata header line (see runAdhoc); only the
  // JSON body after it is ours.
  const nl = raw.indexOf('\n')
  if (nl < 0) return null
  const header = raw.slice(0, nl)
  let body
  try {
    body = JSON.parse(raw.slice(nl + 1))
  } catch (e) {
    return null
  }
  // dbhub >= 1.5 wraps the payload in its standard success envelope —
  // `{"success":true,"data":{"statements":[…]}}` — while older builds answered
  // with the bare `{"statements":[…]}`. Reading only the flat shape made every
  // export (and the row cap) fail soft: parse returned null, so the receipt came
  // back untouched with a `badResult` note. Accept BOTH, and hand callers the
  // array itself so capping mutates the object that is re-serialized.
  const root = body && typeof body === 'object' && !Array.isArray(body)
    ? (body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : body)
    : null
  const statements = root && Array.isArray(root.statements) ? root.statements : null
  if (!statements) return null
  // Validate the WHOLE shape before touching anything.
  for (const st of statements) {
    if (!st || typeof st !== 'object' || Array.isArray(st) || !Array.isArray(st.rows)) return null
  }
  return { header, body, statements }
}

/**
 * Trim every statement's `rows` array to `limit` IN PLACE and return one localized
 * note per statement that actually dropped rows (`truncated`/`shown` are added,
 * `count` is left exactly as dbhub wrote it, the row VALUES are never re-shaped).
 * Shared by the plain cap pass and the export path so both report truncation the
 * same way.
 */
function capStatements(statements, limit, t) {
  const notes = []
  for (let i = 0; i < statements.length; i++) {
    const st = statements[i]
    const total = st.rows.length
    // Exactly `limit` rows is NOT truncation: nothing was dropped.
    if (total <= limit) continue
    st.rows = st.rows.slice(0, limit)
    st.truncated = true
    st.shown = limit
    notes.push(t('result.rowsTruncatedItem', {
      n: String(i + 1), total: String(total), cap: String(limit),
    }))
  }
  return notes
}

// ── result export (CSV / JSON into host-local files) ──────────────────────
//
// `dbhub_execute_sql` accepts an optional `export` argument. When it is set, the
// rows of this call are written to files under DATA_DIR/exports and the receipt
// is REPLACED by a summary (source handle + row counts + absolute paths) — the
// rows themselves never enter the model context. See lib/export.mjs for the
// writer, the CSV dialect, the payload and the file-name sanitization.
//
// Two rules the export path must not break:
//   * the configured default row cap (`options.defaultMaxRows`) does NOT apply
//     by default (an export means "I want all of it"); only an EXPLICIT
//     `maxRows` argument truncates, and then the ordinary localized truncation
//     notice is still the receipt's first line;
//   * FAIL-SOFT — a failed write (or an unparseable receipt) falls back to the
//     receipt the call would have produced WITHOUT export, plus one localized
//     sentence. A failed export must never turn a successful query into an error.

/**
 * The inline receipt a call would return if the export had not been requested:
 * the ordinary row cap applies (call argument > global default), exactly as
 * without `export`, plus one "export failed" sentence.
 */
function inlineFallbackWithExportNote(text, args, code) {
  const cap = resolveRowCap(args, options.get('defaultMaxRows'))
  const inline = cap > 0 ? capExecuteSqlText(text, cap) : text
  return String(inline) + '\n' + currentT('result.exportFailed', { code: String(code || 'unknown') })
}

/**
 * Turn one successful `dbhub_execute_sql` receipt into a summary receipt and the
 * files it points at. FAIL-SOFT by construction (see above).
 *
 * @param text - the receipt `runAdhoc` produced (header line + JSON body).
 * @param opts - `{ format, args, src }`; `src.id` is the source HANDLE and is the
 *   ONLY connection fact that reaches the summary.
 * @returns the replacement receipt text.
 */
function exportReceiptText(text, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const args = o.args && typeof o.args === 'object' ? o.args : {}
  const src = o.src && typeof o.src === 'object' ? o.src : {}
  const srcId = String(src.id || '')
  const format = exportFormatOf(o.format)
  if (!format) return text
  const parsed = parseExecuteSqlReceipt(text)
  if (!parsed) {
    // Not the documented shape: exporting would mean guessing. Keep the inline
    // receipt (already capped the normal way) and say why there is no file.
    return inlineFallbackWithExportNote(text, args, 'badResult')
  }
  const statements = parsed.statements
  if (statements.length === 0) {
    return String(text) + '\n' + currentT('result.exportEmpty')
  }
  // Export means "all of it": the configured default cap is deliberately
  // ignored, and only an EXPLICIT, usable `maxRows` truncates. `0` = unlimited,
  // an unusable value never widens anything (it just means "no truncation for
  // this export").
  const explicitCap = args.maxRows !== undefined && args.maxRows !== null
  const limit = explicitCap ? parseMaxRows(args.maxRows) || 0 : 0
  const notes = limit > 0 ? capStatements(statements, limit, currentT) : []
  let written
  try {
    // `dir` is the user's configured export directory ('' = the plugin default):
    // resolved HERE so lib/export.mjs never has to read the options store.
    written = writeExportFiles({
      dir: resolveExportDir(options.get('exportDir')),
      sourceId: srcId, format, statements, at: new Date(),
    })
  } catch (e) {
    return inlineFallbackWithExportNote(text, args, (e && e.code) || 'unknown')
  }
  const lines = []
  if (notes.length > 0) {
    // Same notice, same first-line position as the plain cap pass.
    lines.push(currentT('result.rowsTruncated', {
      cap: String(limit),
      parts: notes.join(currentT('result.rowsTruncatedSep')),
    }))
  }
  if (format === 'json') {
    lines.push(currentT('result.exportJson', {
      rows: String(written.totalRows),
      n: String(statements.length),
      path: written.files[0].path,
      src: srcId,
    }))
  } else if (written.files.length === 1) {
    lines.push(currentT('result.exportSingle', {
      rows: String(written.totalRows),
      path: written.files[0].path,
      src: srcId,
    }))
  } else {
    lines.push(currentT('result.exportMulti', {
      n: String(statements.length),
      files: String(written.files.length),
      rows: String(written.totalRows),
      src: srcId,
    }))
    for (let i = 0; i < written.files.length; i++) {
      lines.push(currentT('result.exportMultiItem', {
        n: String(i + 1),
        rows: String(written.files[i].rows),
        path: written.files[i].path,
      }))
    }
  }
  lines.push(currentT('result.exportNote'))
  return lines.join('\n')
}

// ── SQL write classification (the session-permission gate) ────────────────
//
// The session permission mode of the composer is a SECOND, independent gate in
// front of the environment's read-only switch: read-only refuses a write here
// (nothing is spawned), workspace-write asks the user once per call, and
// danger-full-access runs unchanged. A deployment without the `sandboxPolicy`
// service (headless/SDK) keeps exactly the old behaviour — no gate at all.
//
// Why the plugin classifies at all: the gate has to answer BEFORE a disposable
// dbhub exists, or a refused call would still cost a process, a temporary TOML
// and a spawn. That is also why the scope is pinned narrowly — R59 makes dbhub
// the judge of "may this connection write", so this classifier may only ever
// REFUSE or ASK. It never allows something dbhub would refuse: an environment
// whose read-only switch is on is still handed to dbhub untouched (`[[tools]]
// readonly` stays the only verdict there), and an ordinary write no longer
// bypasses the user's per-environment switch.
//
// It is deliberately CONSERVATIVE: a statement that does not provably START with
// a read-only keyword is a write, so the worst case is one extra confirmation
// dialog — never an unguarded write.

/** Leading keywords of statements that perform no write by themselves. */
const READ_KEYWORDS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'VALUES', 'TABLE', 'PRAGMA'])

// Keywords that can START the main statement of a `WITH` (CTE) query. Only used
// to LOCATE that main statement; everything before it is CTE scaffolding
// (`RECURSIVE`, names, `AS`, parenthesized sub-queries).
const WITH_MAIN_KEYWORDS = new Set([
  'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'TABLE', 'VALUES',
  'UPSERT', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'CALL', 'EXEC', 'EXECUTE',
  'GRANT', 'REVOKE', 'COPY', 'SET', 'USE', 'BEGIN', 'COMMIT', 'ROLLBACK',
  'ANALYZE', 'VACUUM', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'PRAGMA',
])

/** Characters of the offending statement echoed in the approval prompt. */
export const APPROVAL_SQL_HEAD_MAX = 48

/**
 * How the approval prompt identifies a connection: the same words the card shows
 * («workspace title · environment»), never the opaque source id — a destructive
 * prompt must be answerable without opening the settings page to compare ids.
 * The id stays as the last resort for a row that somehow has no title.
 * @param row - the resolved source row (`title`, `env`).
 * @param fallback - the source id, used only when the row carries no title.
 * @returns one line naming the connection.
 */
export function approvalWhereOf(row, fallback) {
  const title = String((row && row.title) || '').trim()
  const env = String((row && row.env) || '').trim()
  const parts = []
  if (title) parts.push(title)
  // `default` is the unnamed environment; repeating it adds nothing.
  if (env && env !== 'default' && env !== title) parts.push(env)
  const text = parts.join(' · ')
  return text || String(fallback || '')
}

/**
 * Index just past the quoted literal starting at `start` (text[start] is the
 * opening quote). A backslash escape (\') is honoured inside string literals,
 * and a doubled quote ('' or "") continues the same literal — that is what makes
 * "it''s; DROP TABLE x" one string instead of two statements. Backtick
 * identifiers only know the doubled form, so a backslash inside one does not
 * swallow the closing backtick.
 */
function scanQuoted(text, start) {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\' && quote !== '`' && i + 1 < text.length) {
      i += 2
      continue
    }
    if (ch === quote) {
      if (text[i + 1] === quote) {
        i += 2
        continue
      }
      return i + 1
    }
    i += 1
  }
  return text.length
}

/**
 * Split one SQL text into statements at TOP-LEVEL semicolons, with comments
 * removed. A `;` inside `'…'`, `"…"`, `` `…` ``, a `-- …`/`# …` line comment or
 * a block comment does not split. Pure.
 *
 * MySQL EXECUTABLE comments (the `/*!` form) are parsed by the SERVER, so only
 * their `/*!` marker and version digits are dropped and the body is kept: an
 * executable `DROP TABLE x` must classify as a write, not as a comment.
 * @returns the raw statement fragments, in order (comments replaced by a space).
 */
function topLevelStatements(sql) {
  const text = String(sql === undefined || sql === null ? '' : sql)
  const out = []
  let buf = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = scanQuoted(text, i)
      buf += text.slice(i, end)
      i = end
      continue
    }
    if ((ch === '-' && next === '-') || ch === '#') {
      i += ch === '#' ? 1 : 2
      while (i < text.length && text[i] !== '\n') i += 1
      buf += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      if (text.slice(i, i + 3) === '/*!') {
        i += 3
        while (i < text.length && /[0-9]/.test(text[i])) i += 1
        buf += ' '
        continue
      }
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i = Math.min(i + 2, text.length)
      buf += ' '
      continue
    }
    if (ch === ';') {
      out.push(buf)
      buf = ''
      i += 1
      continue
    }
    buf += ch
    i += 1
  }
  out.push(buf)
  return out
}

/** First WORD of a statement (empty when it starts with punctuation). */
function leadingKeyword(statement) {
  const m = String(statement || '').match(/^\s*([A-Za-z_][A-Za-z0-9_$]*)/)
  return m ? m[1].toUpperCase() : ''
}

/**
 * The main statement keyword of a `WITH` query: scan past the CTE list (parenthesized
 * blocks, names, `AS`, `RECURSIVE`) and return the first statement keyword at
 * paren depth 0. `''` when none is found — which `classifySql` treats as a write.
 */
function withMainKeyword(statement) {
  const text = String(statement || '')
  const lead = text.match(/^\s*WITH\b/i)
  let i = lead ? lead[0].length : 0
  let depth = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = scanQuoted(text, i)
      continue
    }
    if (ch === '(') {
      depth += 1
      i += 1
      continue
    }
    if (ch === ')') {
      if (depth > 0) depth -= 1
      i += 1
      continue
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j += 1
      const word = text.slice(i, j).toUpperCase()
      if (word !== 'RECURSIVE' && WITH_MAIN_KEYWORDS.has(word)) return word
      i = j
      continue
    }
    i += 1
  }
  return ''
}

/**
 * Decide whether one `dbhub_execute_sql` text may WRITE, conservatively.
 *
 * Any single statement that is not provably read-only makes the WHOLE call a
 * write (`SELECT 1; DROP TABLE x` is a write). Empty input / comments only is a
 * READ: dbhub itself reports the empty statement, and the gate must not turn its
 * error into a permission prompt.
 *
 * Pure; exported so the boundaries are pinned by unit tests without spawning.
 * @returns `{ writes, keyword, statement }` — `keyword` is the offending
 *   statement's main keyword (`UNKNOWN` when it does not start with a word), and
 *   `statement` is that statement with comments removed and whitespace collapsed.
 */
export function classifySql(sql) {
  for (const raw of topLevelStatements(sql)) {
    const statement = raw.replace(/\s+/g, ' ').trim()
    if (!statement) continue
    const keyword = leadingKeyword(statement)
    const main = keyword === 'WITH' ? withMainKeyword(statement) : keyword
    if (READ_KEYWORDS.has(main)) continue
    // Everything else is a write on purpose (see the block comment above).
    return { writes: true, keyword: main || keyword || 'UNKNOWN', statement }
  }
  return { writes: false, keyword: '', statement: '' }
}

/**
 * The agent that delegated the calling session, or `undefined` for a root
 * session. A child records `parentSession` in its own header, and the Agent
 * registry keys live agents by that same session id.
 */
function delegatingAgentOf(ctx, session) {
  const header = session && session.header
  const parentId = header && header.parentSession
  if (!parentId) return undefined
  const agents = ctx.get('agents')
  if (!agents || typeof agents.get !== 'function') return undefined
  try {
    return agents.get(parentId)
  } catch (e) {
    return undefined
  }
}

/**
 * A session's OWN recorded sandbox override, or `undefined` when it never
 * declared one. This is the composer preset the user picked for that session,
 * as opposed to `resolve().mode`, which folds in the deployment default.
 */
function declaredModeOf(policy, session) {
  if (!session || typeof policy.overrideOf !== 'function') return undefined
  try {
    return policy.overrideOf(session) || undefined
  } catch (e) {
    return undefined
  }
}

/**
 * The sandbox mode that decides whether this write must ask.
 *
 * The composer setting is the single source of truth, and a delegated session
 * CARRIES it: DSH copies the parent's override onto the child's own log as
 * `source:'delegation'`, so "full access" is inherited by children no matter
 * whether the parent is still running. The parent is consulted only as a
 * fallback for a child that somehow has no mode of its own — never as a way to
 * re-open a question the composer already answered.
 *
 * @returns the effective mode, or `undefined` for an unknown one (no gate).
 */
function modeForWriteGate(ctx, policy, session) {
  const declared = declaredModeOf(policy, session)
  if (declared !== undefined) return declared
  const parent = delegatingAgentOf(ctx, session)
  if (parent) {
    const inherited = declaredModeOf(policy, parent.session)
    if (inherited !== undefined) return inherited
  }
  const resolved = policy.resolve(session === undefined ? {} : { session })
  return resolved && resolved.mode
}

/**
 * Where the approval prompt for this call has to be shown.
 *
 * A root session answers for itself. A delegated child CANNOT: DSH pins every
 * child's approval policy to `never` and its human-interaction seam rejects a
 * subagent caller, so asking on the child's behalf parks a card nobody can see
 * until the call times out. The prompt therefore goes to the delegating agent,
 * which owns the turn the child is running inside of.
 */
function approvalRouteOf(ctx, agent) {
  const session = agent && agent.session
  const header = session && session.header
  if (!header || header.origin !== 'subagent') return { agent, delegated: false }
  const parent = delegatingAgentOf(ctx, session)
  if (!parent) return { agent, delegated: true, unreachable: true }
  return { agent: parent, delegated: true, unreachable: false }
}

/**
 * The session-permission gate for ONE `dbhub_execute_sql` call.
 *
 * Returns `null` when the call may proceed (and the disposable dbhub is spawned
 * exactly as before), or a model-facing refusal — in which case NOTHING was
 * spawned, no temporary file was written and the store was not touched.
 *
 * Degradations are deliberate: a missing `sandboxPolicy` service means "this
 * deployment has no session permission model" (headless/SDK), so no gate is
 * installed; a `resolve()` that throws (e.g. an unusable session cwd) does the
 * same after one warning, because breaking every write on a permission probe
 * would be worse than the old behaviour. Only the APPROVAL path fails closed.
 */
async function sessionWriteGate(ctx, src, args, exec) {
  // The user's per-environment read-only switch keeps its own semantics: dbhub
  // refuses the write itself and the plugin only explains how to lift it.
  if (src.row.ro === true) return null
  const rawSql = args && args.sql
  const verdict = classifySql(rawSql === undefined || rawSql === null ? '' : rawSql)
  if (!verdict.writes) return null
  const policy = ctx.get('sandboxPolicy')
  if (!policy || typeof policy.resolve !== 'function') return null
  const agent = exec ? exec.agent : undefined
  let mode
  try {
    mode = modeForWriteGate(ctx, policy, agent ? agent.session : undefined)
  } catch (e) {
    warnOnce('sandbox-policy', currentT('log.policyResolveFailed'))
    return null
  }
  if (mode === 'read-only') return { ok: false, text: currentT('result.sessionReadOnly') }
  // Full access never asks. That is what the preset MEANS — DSH pairs it with
  // the `never` approval policy — so a gate that prompted anyway would only
  // hand the model an instant "rejected" for a box the user already opted out
  // of. An unknown mode keeps the old behaviour rather than inventing a rule
  // the session never declared.
  if (mode !== 'workspace-write') return null
  const approval = ctx.get('approval')
  if (!approval || typeof approval.request !== 'function') {
    return { ok: false, text: currentT('result.writeNoApproval') }
  }
  const route = approvalRouteOf(ctx, agent)
  // The child's prompt belongs to a parent that can no longer accept one (its
  // turn already ended). Say so at once: waiting would only burn the call's
  // timeout and then report a generic refusal.
  if (route.unreachable) return { ok: false, text: currentT('result.writeDelegatedNoChannel') }
  // The dialog names the connection the way the CARD names it (workspace title,
  // then environment) plus the statement TYPE and a SHORT scrubbed prefix. The
  // opaque source id used to be the only identification, so the user had to go
  // compare ids in the settings page before answering "is this the database I
  // think it is?" — unacceptable for a destructive prompt. The whole statement
  // still does not belong in a prompt (nor in the session log, where `reason` is
  // appended), and no DSN/host/account may appear.
  const head = scrubSecrets(verdict.statement.slice(0, APPROVAL_SQL_HEAD_MAX), src.row.dsn)
  // The endpoint leads, the human names follow: "am I really about to ALTER the
  // production box?" is answered by `mysql://127.0.0.1:3306/app`, and the
  // workspace/environment names say which configured row that is. `connLabel`
  // has already dropped the userinfo, so no account or password can appear.
  const conn = connLabel(src.row.dsn)
  const reasonKey = route.delegated ? 'approval.writeReasonDelegated' : 'approval.writeReason'
  const displayReason = currentT(reasonKey, {
    conn,
    where: scrubSecrets(approvalWhereOf(src.row, src.id), src.row.dsn),
    kind: verdict.keyword,
    head,
  })
  // A `${policy:'never'}` target answers `'rejected'` without ever dispatching,
  // so the prompt would resolve instantly and the model could not tell that
  // nobody was asked. Report the missing channel instead of a decision.
  if (approval.overrideOf && approval.overrideOf(route.agent.session) === 'never') {
    return { ok: false, text: currentT(route.delegated ? 'result.writeDelegatedNoChannel' : 'result.writeNoApproval') }
  }
  let outcome
  try {
    outcome = await approval.request({
      agent: route.agent,
      toolName: (exec && exec.name) || 'dbhub_execute_sql',
      ...(exec && exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: displayReason,
      displayReason,
      signal: exec ? exec.signal : undefined,
    })
  } catch (e) {
    // Outside an open turn, or an answerer that rejects: fail CLOSED.
    warnOnce('write-approval', currentT('log.approvalRequestFailed'))
    return {
      ok: false,
      text: currentT(route.delegated ? 'result.writeDelegatedNoChannel' : 'result.writeApprovalError'),
    }
  }
  if (outcome === 'allowed-once') return null
  if (outcome === 'unavailable') {
    return { ok: false, text: currentT(route.delegated ? 'result.writeDelegatedNoChannel' : 'result.writeNoApproval') }
  }
  return { ok: false, text: currentT(route.delegated ? 'result.writeDelegatedDenied' : 'result.writeDenied') }
}

/**
 * Resolve the dbhub runtime for ONE model-driven tool call, asking the user
 * exactly once when it is missing.
 *
 * This is the ONLY place an install can start, and it starts only after the DSH
 * approval service answered `allowed-once`. There is no boot-time download, no
 * silent install anywhere in the tool path, and no background upgrade: the
 * release is pinned (runtime.mjs `DBHUB_PINNED_VERSION`) and lands in a private
 * prefix. A deployment with no approval channel (headless, a `never` policy, or
 * a delegated child whose parent is gone) gets a refusal that names the pinned
 * spec instead of a download.
 *
 * @returns `{ exe }` on success, `{ text }` for a model-facing refusal.
 */
async function ensureDbhubRuntime(ctx, subprocess, exec) {
  const signal = exec ? exec.signal : undefined
  try {
    return { exe: await resolveDbhubExe(subprocess, signal) }
  } catch (e) {
    if (!e || e.code !== 'DBHUB_NOT_INSTALLED') throw e
  }
  const approval = ctx.get('approval')
  if (!approval || typeof approval.request !== 'function') {
    return { text: currentT('result.installNoApproval', { v: DBHUB_INSTALL_SPEC }) }
  }
  const route = approvalRouteOf(ctx, exec ? exec.agent : undefined)
  if (route.unreachable) return { text: currentT('result.installDelegatedNoChannel', { v: DBHUB_INSTALL_SPEC }) }
  // A `never` target answers 'rejected' without dispatching: report the missing
  // channel instead of inventing a decision the user never made.
  if (approval.overrideOf && approval.overrideOf(route.agent.session) === 'never') {
    return { text: currentT('result.installNoApproval', { v: DBHUB_INSTALL_SPEC }) }
  }
  const displayReason = currentT('approval.installReason', { v: DBHUB_INSTALL_SPEC })
  let outcome
  try {
    outcome = await approval.request({
      agent: route.agent,
      toolName: (exec && exec.name) || 'dbhub_execute_sql',
      ...(exec && exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: displayReason,
      displayReason,
      signal,
    })
  } catch (e) {
    warnOnce('install-approval', currentT('log.approvalRequestFailed'))
    return { text: currentT('result.installApprovalError', { v: DBHUB_INSTALL_SPEC }) }
  }
  if (outcome === 'unavailable') {
    return { text: currentT('result.installNoApproval', { v: DBHUB_INSTALL_SPEC }) }
  }
  if (outcome !== 'allowed-once') {
    return { text: currentT('result.installDenied', { v: DBHUB_INSTALL_SPEC }) }
  }
  try {
    return { exe: await installDbhub(subprocess, signal) }
  } catch (e) {
    return { text: currentT('result.dbhubFetchFailed', { msg: String((e && e.message) || e) }) }
  }
}

// One shared body for the source-parameterized tools: resolve the `source`
// handle to a configured connection (DSN stays host-side), strip the routing
// arg, run a one-shot dbhub process, and attach credentials guidance when the
// failure looks like an auth/connect problem. Routing keeps the tool DECLARATION
// count constant no matter how many workspaces × environments exist.
async function runSourceTool(ctx, subprocess, base, args, exec) {
  if (!state.isEnabled()) return disabledReply()
  // The session workspace is the primary key of source resolution: a handle
  // that matches several workspaces resolves to THIS one, and only a genuine
  // tie is bounced back as an ambiguity.
  const { current } = await currentWorkspace(ctx, exec)
  const src = await resolveSource(ctx, subprocess, args.source, { preferredWsPath: current ? current.path : '' })
  if (!src) {
    return {
      ok: false,
      text: currentT('result.noSource', { src: String((args && args.source) || '') }),
    }
  }
  if (src.ambiguous) return ambiguousReply(args && args.source, src.ambiguous)
  const mcpArgs = {}
  for (const key of Object.keys(args || {})) {
    // `maxRows` (this call's result cap) and `export` (write the rows to a
    // host-local file) are OUR arguments, not upstream ones: forwarding them
    // would send dbhub options its tool schema does not know.
    if (key !== 'source' && key !== 'maxRows' && key !== 'export') mcpArgs[key] = args[key]
  }
  // Session permission gate — `execute_sql` ONLY. It lives here, after the
  // source row is resolved (the environment's read-only switch decides whether
  // there is anything new to do) and BEFORE `runAdhoc`, so a refused write never
  // spawns dbhub, never writes a temporary TOML and never touches the store.
  // `search_objects` is a read by construction and keeps its old path, and
  // `dbhub_configure` never enters this function at all.
  if (base === 'execute_sql') {
    const refusal = await sessionWriteGate(ctx, src, args, exec)
    if (refusal) return refusal
  }
  // The dbhub runtime comes FIRST — before a secret is resolved and before any
  // process exists. A missing binary is a user decision (one approval prompt),
  // never a silent download; a refusal stops the call with the pinned spec named.
  const runtime = await ensureDbhubRuntime(ctx, subprocess, exec)
  if (!runtime.exe) return { ok: false, text: runtime.text }
  // The row's options ride the connection descriptor: a read-only environment
  // runs dbhub with a generated TOML (`[[tools]] readonly`), a tunnelled one
  // with the `ssh_*` fields. A plain row is byte-for-byte the 5.0.1 `--dsn` path.
  //
  // Secrets may only exist as references into the DSH credential store (the SSH
  // login password AND the database password embedded in the DSN); resolve them
  // for THIS call (never cached, never surfaced). A reference whose value is gone
  // fails here — before any dbhub process exists — because spawning with an empty
  // secret would report a misleading authentication failure.
  let conn
  try {
    conn = await resolveEnvSecrets(credentialsOf(ctx), {
      dsn: src.row.dsn,
      ro: src.row.ro === true,
      ssh: src.row.ssh || null,
      dsnPasswordRef: src.row.dsnPasswordRef,
    })
  } catch (e) {
    if (e && e.code === 'sshSecretMissing') return { ok: false, text: currentT('result.sshSecretMissing') }
    if (e && e.code === 'dsnSecretMissing') return { ok: false, text: currentT('result.dsnSecretMissing') }
    throw e
  }
  const res = await runAdhoc(
    subprocess, conn,
    base, mcpArgs, Object.assign({}, exec, { exe: runtime.exe }),
    currentT('label.conn', { src: src.id, dsn: connLabel(src.row.dsn) }),
  )
  if (res.ok && base === 'execute_sql') {
    // Export FIRST: it replaces the receipt with a summary + file paths, and it
    // intentionally bypasses the configured default row cap (only an explicit
    // `maxRows` truncates — see exportReceiptText). Without `export` the receipt
    // takes the unchanged inline path: the global default (or this call's
    // override) is applied to the text itself — see capExecuteSqlText. 0 =
    // unlimited.
    const exportFormat = exportFormatOf(args && args.export)
    if (exportFormat) {
      res.text = exportReceiptText(res.text, { format: exportFormat, args, src })
    } else {
      const cap = resolveRowCap(args, options.get('defaultMaxRows'))
      if (cap > 0) res.text = capExecuteSqlText(res.text, cap)
    }
  }
  if (!res.ok && readOnlyViolation(res.text)) {
    // dbhub refused a statement because the environment is read-only. Point the
    // model at the user-only switch instead of letting it retry blindly (or
    // worse, try to lift the restriction itself).
    res.text += '\n' + currentT('result.readOnlyHint')
  } else if (!res.ok && likelyAuthOrConnError(res.text)) {
    res.text += '\n' + currentT('result.authHint', { src: src.id })
  }
  return res
}

// ── dbhub_configure body ──────────────────────────────────────────────────

// Host-side connection probe (raw ok/message, never surfaced unscrubbed).
// `conn` is the full descriptor `{ dsn, ro, ssh }` so a probe validates the
// EFFECTIVE connection (tunnel included) rather than a bare DSN. A stored tunnel
// credential may be a reference into the DSH credential store: it is resolved for
// this probe only. An unresolvable reference is reported as "re-enter the
// password" instead of probing with an empty one (which would look like an SSH
// authentication failure).
async function probeResult(ctx, subprocess, conn) {
  let effective
  try {
    effective = await resolveEnvSecrets(credentialsOf(ctx), conn)
  } catch (e) {
    if (e && e.code === 'sshSecretMissing') return { ok: false, message: currentT('result.sshSecretMissing') }
    if (e && e.code === 'dsnSecretMissing') return { ok: false, message: currentT('result.dsnSecretMissing') }
    return { ok: false, message: String((e && e.message) || e) }
  }
  try {
    const p = await probeConnection(subprocess, effective)
    return { ok: !!p.ok, message: p.message }
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) }
  }
}

// Localized "✅ reachable / ⚠️ failed" line from a probe outcome.
function probeSoundText(probe) {
  return probe.ok ? currentT('result.savedProbeOk') : currentT('result.savedProbeFail', { msg: probe.message })
}

// Host-side connection check appended to every configure result so the model
// knows immediately whether the saved DSN works (it never has to discover the
// truth by trial-and-error). Probe failures surface the scrubbed reason.
async function connCheckText(ctx, subprocess, conn) {
  return probeSoundText(await probeResult(ctx, subprocess, conn))
}

// Rename a persisted environment in place (model-callable). The connection
// itself does not change, so no credential is re-entered and nothing is
// probed: only the handle the model resolves against changes. Renaming onto an
// existing environment needs the user's confirmation, because it would drop
// that environment's connection.
async function runRename(userQuestions, exec, target, renameFrom, toEnv) {
  const wsPath = target.path
  const from = normalizeEnvName(renameFrom)
  const to = normalizeEnvName(toEnv)
  if (from === to) {
    return {
      ok: true,
      text: currentT('result.renameNoop', {
        env: to,
        srcId: sourceIdOf({ title: target.title, wsPath, env: to }),
      }),
    }
  }
  const persisted = listWorkspaceEnvironments(store).filter((r) => r.wsPath === wsPath)
  const fromRow = persisted.find((r) => r.env === from)
  if (!fromRow) {
    return {
      ok: false,
      text: currentT('result.renameMissing', {
        env: from,
        title: target.title,
        list: persisted.map((r) => r.env).join(', ') || '-',
      }),
    }
  }
  const toRow = persisted.find((r) => r.env === to)
  if (toRow) {
    const ans = await askUser(userQuestions, exec.agent, exec.signal, [
      {
        id: 'overwrite',
        header: currentT('result.renameOverwriteHeader', { title: target.title }),
        question: currentT('result.renameOverwriteQ', { from, to, conn: connLabel(toRow.dsn) }),
        options: [{ label: currentT('result.renameOverwriteOk') }],
      },
    ])
    const picked = answerItemOf(ans, 'overwrite')
    if (!(picked && picked.selected && picked.selected.length)) {
      return canceledReply()
    }
  }
  const renamed = renameWorkspaceEnv(wsPath, from, to, { confirm: !!toRow })
  if (!renamed) {
    return { ok: false, text: currentT('result.renameMissing', { env: from, title: target.title, list: '-' }) }
  }
  if (!renamed.renamed) {
    // Defensive: the confirmation above is the only way past a collision, so a
    // refused rename here means the store changed under the dialog.
    return canceledReply()
  }
  refreshToolCount()
  state.touch()
  return {
    ok: true,
    text: currentT('result.renameOk', {
      title: target.title,
      from: from,
      to: renamed.name,
      conn: connLabel(fromRow.dsn),
      srcId: sourceIdOf({ title: target.title, wsPath, env: renamed.name }),
    }),
  }
}

// Copy an already-configured connection into THIS workspace (model-callable).
// The DSN is read and written host-side only: the model passes a source
// handle, never a connection string, so the copy creates a real local
// connection without any credential crossing the model context. This is the
// sanctioned way to reuse another workspace's connection — using that
// workspace's source handle directly would query a different target.
//
// Replacing an existing environment of THIS workspace is a destructive write
// (the stored connection and its credentials are gone), so it asks the user
// first. The copy also takes the SOURCE row's options: the tunnel is part of
// "how to reach this target" and the read-only flag is part of the safety intent
// — inheriting the TARGET's old bastion would point the new connection at a
// throwaway host.
async function runCopyFrom(ctx, subprocess, exec, target, copyFrom, envName0) {
  const src = await resolveSource(ctx, subprocess, copyFrom, { preferredWsPath: target.path })
  if (!src) return { ok: false, text: currentT('result.noSource', { src: copyFrom }) }
  if (src.ambiguous) return ambiguousReply(copyFrom, src.ambiguous)
  if (src.row.wsPath === target.path && src.row.env === envName0) {
    return { ok: false, text: currentT('result.copySelf', { title: target.title, env: envName0 }) }
  }
  const existing = listWorkspaceEnvironments(store).find((r) => r.wsPath === target.path && r.env === envName0)
  if (existing) {
    const ans = await askUser(ctx.get('userQuestions'), exec.agent, exec.signal, [
      {
        id: 'overwrite',
        header: currentT('result.copyOverwriteHeader', { title: target.title }),
        question: currentT('result.copyOverwriteQ', { env: envName0, conn: connLabel(existing.dsn) }),
        options: [{ label: currentT('result.copyOverwriteOk') }],
      },
    ])
    const picked = answerItemOf(ans, 'overwrite')
    if (!(picked && picked.selected && picked.selected.length)) {
      return canceledReply()
    }
  }
  // The database password travels with the SOURCE row: a persisted source keeps
  // the reference it already has (shared verbatim — copying must never mint a
  // second secret), while an auto-discovered source (its DSN still carries the
  // project's password) is split here, exactly like a first-time save.
  const copiedDsn = src.row.dsnPasswordRef
    ? { dsn: src.row.dsn, dsnPasswordRef: src.row.dsnPasswordRef }
    : await preparedDsn(ctx, src.row.dsn)
  const envName = setWorkspaceEnv(target.path, envName0, copiedDsn.dsn, 'copied', {
    readOnly: src.row.ro === true,
    // The source's SSH block is copied VERBATIM — including its credential
    // references, which are shared with the source row (never re-minted).
    ssh: src.row.ssh || null,
    dsnPasswordRef: copiedDsn.dsnPasswordRef,
  })
  // A confirmed overwrite replaced the target's old tunnel block and password
  // reference: release them when the source copy does not share them.
  if (existing) {
    await releaseSshSecrets(credentialsOf(ctx), existing.ssh)
    await releaseDsnSecret(credentialsOf(ctx), existing.dsnPasswordRef)
  }
  refreshToolCount()
  state.touch()
  const sound = await connCheckText(ctx, subprocess, {
    dsn: copiedDsn.dsn,
    ro: src.row.ro === true,
    ssh: src.row.ssh || null,
    dsnPasswordRef: copiedDsn.dsnPasswordRef,
  })
  return {
    ok: true,
    text: currentT('result.copiedOk', {
      title: target.title,
      env: envName,
      fromTitle: src.row.title,
      fromEnv: src.row.env,
      conn: connLabel(src.row.dsn),
      srcId: sourceIdOf({ title: target.title, wsPath: target.path, env: envName }),
    }) + ' ' + sound,
  }
}

// Persist one environment and report the resulting source handle. No resident
// server to sync — the next call resolves this row's DSN and spawns on demand.
// state.touch() republishes the settings mirror so a connection configured in
// the chat shows up on the card immediately. A host-side probe runs right
// after saving and its outcome rides the result text; pass `probe` to reuse an
// outcome already computed for the same DSN (avoids double-probing).
async function persistEnv(ctx, subprocess, ws, env, dsn, source, probe, opts) {
  // The row this write replaces (if any): its credential references are released
  // after the write when nothing else uses them (a shared ref is kept).
  const previous = listWorkspaceEnvironments(store).find((r) => r.wsPath === ws.path && r.env === normalizeEnvName(env))
  // Credential FIRST, connection file second (see config.encryptSshSecrets /
  // encryptDsnPassword).
  const effectiveOpts = await preparedOpts(ctx, opts)
  const prepared = await preparedDsn(ctx, dsn)
  let envName
  try {
    envName = setWorkspaceEnv(ws.path, env, prepared.dsn, source, {
      ...effectiveOpts,
      dsnPasswordRef: prepared.dsnPasswordRef,
    })
  } catch (e) {
    await releaseDsnSecret(credentialsOf(ctx), prepared.dsnPasswordRef)
    throw e
  }
  if (previous) {
    await releaseSshSecrets(credentialsOf(ctx), previous.ssh)
    await releaseDsnSecret(credentialsOf(ctx), previous.dsnPasswordRef)
  }
  refreshToolCount()
  state.touch()
  const row = listWorkspaceEnvironments(store).find((r) => r.wsPath === ws.path && r.env === envName)
  const conn = row
    ? { dsn: row.dsn, ro: row.ro, ssh: row.ssh, dsnPasswordRef: row.dsnPasswordRef }
    : { dsn: prepared.dsn, ro: false, ssh: null, dsnPasswordRef: prepared.dsnPasswordRef }
  const sound = probe ? probeSoundText(probe) : await connCheckText(ctx, subprocess, conn)
  return {
    ok: true,
    text: currentT('result.savedOk', {
      slug: ws.title,
      env: envName,
      srcId: sourceIdOf({ title: ws.title, wsPath: ws.path, env: envName }),
    }) + ' ' + sound,
  }
}

// ── environment options (read-only switch, SSH tunnel) ────────────────────
//
// These are the model-facing halves of two environment properties. The
// asymmetry is deliberate (D7): a model may TIGHTEN (turn read-only on, add a
// tunnel) but must never RELAX a user's safety switch — turning read-only off is
// a user-only action on the configuration page. Tunnel secrets are likewise
// user-only: the model can name a host/user/key path, and the password or key
// passphrase is collected in a UI dialog.

const SSH_ARG_KEYS = ['sshHost', 'sshPort', 'sshUser', 'sshAuthKind', 'sshKeyPath', 'sshProxyJump']
// Credentials the user already supplied in the conversation are legitimate
// configure inputs; they only ever travel host-side from here on.
const CONN_ARG_KEYS = ['type', 'host', 'port', 'database', 'user', 'dsn', 'password']

const argText = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')

/** Whether the call asks for tunnel configuration at all. */
function sshRequested(args) {
  return !!args && (args.sshOff === true || SSH_ARG_KEYS.some((k) => argText(args[k]) !== ''))
}

/** Whether the call carries connection facts (as opposed to options only). */
function hasConnFacts(args) {
  return !!args && CONN_ARG_KEYS.some((k) => argText(args[k]) !== '')
}

// Read the user's answer out of an askUser response (custom text first, then a
// selected option whose label is not a "leave blank" placeholder).
function answerText(ans, id) {
  const item = answerItemOf(ans, id)
  if (!item) return ''
  if (item.custom && String(item.custom).trim()) return String(item.custom).trim()
  if (item.selected && item.selected.length) {
    const s = String(item.selected[0])
    return s.startsWith('留空') ? '' : s
  }
  return ''
}

function answersEmpty(ans) {
  return !ans || !Array.isArray(ans.answers) || ans.answers.length === 0
}

/**
 * The one "the user dismissed the dialog" reply, and the one predicate that
 * detects it.
 *
 * A dismissed/closed ask resolves to `undefined` (or an empty answer list), which
 * must NEVER be read as "the user left every field blank" — that interpretation
 * once persisted a connection built from fallbacks and overwrote a stored
 * password with an empty one. Every dialog in this file routes its cancel through
 * these two, so a new dialog cannot quietly skip the check.
 */
function asksCanceled(ans) {
  return answersEmpty(ans)
}
function canceledReply() {
  return { ok: false, text: currentT('result.modeCanceled') }
}

/**
 * Turn the model's SSH arguments plus a stored tunnel into a patch, asking the
 * user (never the model) for anything secret.
 * @returns `{ ssh }` (undefined = "not requested", null = "clear it"),
 *   `{ canceled: true }`, or `{ error: 'missingUser'|'multiHop'|'missingAuth' }`.
 */
async function resolveSshRequest(ctx, exec, existingSsh, args) {
  if (args.sshOff === true) return { ssh: null }
  if (!sshRequested(args)) return { ssh: undefined }
  const host = argText(args.sshHost) || (existingSsh && existingSsh.host) || ''
  const user = argText(args.sshUser) || (existingSsh && existingSsh.user) || ''
  if (!host || !user) return { error: 'missingUser' }
  const auth = args.sshAuthKind === 'password' || args.sshAuthKind === 'key'
    ? args.sshAuthKind
    : (existingSsh && existingSsh.auth) || 'key'
  const port = argText(args.sshPort) ? Number(argText(args.sshPort)) : (existingSsh && existingSsh.port) || 22
  const proxyJump = argText(args.sshProxyJump) !== ''
    ? argText(args.sshProxyJump)
    : (existingSsh && existingSsh.proxyJump) || ''
  if (sshProxyJumpHops(proxyJump) > 1) return { error: 'multiHop' }
  let keyPath = argText(args.sshKeyPath) || (existingSsh && existingSsh.keyPath) || ''
  // A stored secret is either plaintext (legacy) or a credential REFERENCE into
  // the DSH store. Either way it counts as "we already have a secret": the dialog
  // is only for a missing one, and the reference is carried through unchanged
  // when the user does not type a new secret (blank = keep the stored value).
  let password = (existingSsh && existingSsh.auth === 'password' && existingSsh.password) || ''
  let passphrase = (existingSsh && existingSsh.auth === 'key' && existingSsh.passphrase) || ''
  let passwordRef = (existingSsh && existingSsh.auth === 'password' && existingSsh.passwordRef) || ''
  let passphraseRef = (existingSsh && existingSsh.auth === 'key' && existingSsh.passphraseRef) || ''
  const keep = existingSsh && existingSsh.auth === auth
  if (!keep) {
    // Switching auth kind: the other kind's secret does not apply.
    password = ''
    passphrase = ''
    passwordRef = ''
    passphraseRef = ''
    if (auth === 'key' && argText(args.sshKeyPath) === '' && existingSsh) keyPath = ''
  }
  const userQuestions = ctx.get('userQuestions')
  const connMeta = host + ':' + String(port)
  if (auth === 'password' && !password && !passwordRef) {
    const ans = await askUser(userQuestions, exec.agent, exec.signal, [
      {
        id: 'sshPassword',
        header: currentT('result.askSshPwdHeader', { conn: connMeta }),
        question: currentT('result.askSshPwdQ', { host, port: String(port) }),
      },
    ])
    if (asksCanceled(ans)) return { canceled: true }
    password = answerText(ans, 'sshPassword')
    if (!password) return { error: 'missingAuth' }
  }
  if (auth === 'key' && !keyPath) {
    const ans = await askUser(userQuestions, exec.agent, exec.signal, [
      {
        id: 'sshKey',
        header: currentT('result.askSshKeyHeader', { conn: connMeta }),
        question: currentT('result.askSshKeyQ'),
      },
      {
        id: 'sshPassphrase',
        header: currentT('result.askSshPassphraseHeader', { conn: connMeta }),
        question: currentT('result.askSshPassphraseQ'),
      },
    ])
    if (asksCanceled(ans)) return { canceled: true }
    keyPath = answerText(ans, 'sshKey')
    if (!keyPath) return { error: 'missingAuth' }
    passphrase = answerText(ans, 'sshPassphrase')
  }
  const ssh = normalizeSshOptions({
    host,
    port,
    user,
    auth,
    keyPath: auth === 'key' ? keyPath : undefined,
    passphrase: auth === 'key' ? passphrase : undefined,
    passphraseRef: auth === 'key' ? passphraseRef : undefined,
    password: auth === 'password' ? password : undefined,
    passwordRef: auth === 'password' ? passwordRef : undefined,
    proxyJump,
  })
  if (!ssh) return { error: 'missingAuth' }
  return { ssh }
}

/** Localized message for one `resolveSshRequest` failure. */
function sshErrorText(error) {
  if (error === 'missingUser') return currentT('result.sshMissingUser')
  if (error === 'multiHop') return currentT('result.sshMultiHopUnsupported')
  return currentT('result.sshMissingAuth')
}

/** Store options implied by the model's arguments (undefined = preserve). */
function pendingOptionsOf(args, sshPlan) {
  const opts = {}
  if (args.readOnly !== undefined) opts.readOnly = args.readOnly === true
  if (sshPlan && sshPlan.ssh !== undefined) opts.ssh = sshPlan.ssh
  return Object.keys(opts).length > 0 ? opts : undefined
}

/**
 * Move a new plaintext SSH secret into the DSH credential service immediately
 * BEFORE the store write that keeps only its reference. Called at each write
 * point (never when the command might still be cancelled), so a discarded dialog
 * cannot leave an orphan credential behind. A blank secret kept the stored
 * reference during the merge, so the helper leaves it untouched.
 */
async function preparedOpts(ctx, opts) {
  if (!opts || !opts.ssh) return opts
  return { ...opts, ssh: await encryptSshSecrets(credentialsOf(ctx), opts.ssh) }
}

/**
 * The same "credential first, connection file second" step for the DSN itself:
 * split its password out and store the value in the DSH credential service, so
 * the row that is written holds only the reference.
 *
 * Returns `{ dsn, dsnPasswordRef }`; `dsnPasswordRef` is `null` when there is no
 * password to split (or when it could not be split safely / stored — the
 * documented degradation keeps the plaintext in the owner-only file and warns
 * once).
 */
async function preparedDsn(ctx, dsn) {
  const prepared = await encryptDsnPassword(credentialsOf(ctx), dsn)
  return { dsn: prepared.dsn, dsnPasswordRef: prepared.dsnPasswordRef || null }
}

/**
 * Options-only call: the model (or the user) flipped read-only / configured a
 * tunnel without re-describing the connection. The DSN is untouched; an
 * auto-discovered environment is promoted to a persisted row so the option has
 * a home (D10) — that promotion happens ONLY on this explicit action.
 */
async function runOptionsOnly(ctx, subprocess, target, envName0, srcId, args, sshPlan) {
  const wsPath = target.path
  let promoted = false
  let row = listWorkspaceEnvironments(store).find((r) => r.wsPath === wsPath && r.env === envName0)
  const opts = pendingOptionsOf(args, sshPlan)
  if (!row) {
    let auto
    try {
      const envs = await resolveWorkspaceEnvs(subprocess, ctx.get('fs'), wsPath, undefined)
      auto = envs.find((r) => r.env === envName0)
    } catch (e) {
      auto = undefined
    }
    if (!auto) return { ok: false, text: currentT('result.needConnFirst') }
    // Same credential-first rule as a save: the auto-discovered DSN carries the
    // project's password, so it is split out before the row is written.
    const promotedDsn = await preparedDsn(ctx, auto.dsn)
    const name = setWorkspaceEnv(wsPath, envName0, promotedDsn.dsn, 'promoted', {
      ...(await preparedOpts(ctx, opts)),
      dsnPasswordRef: promotedDsn.dsnPasswordRef,
    })
    row = listWorkspaceEnvironments(store).find((r) => r.wsPath === wsPath && r.env === name)
    promoted = true
  } else if (opts) {
    const previousSsh = row.ssh
    const name = setWorkspaceEnvOptions(wsPath, envName0, await preparedOpts(ctx, opts))
    if (!name) return { ok: false, text: currentT('result.needConnFirst') }
    // Release references the replaced block owned and no row uses any more.
    await releaseSshSecrets(credentialsOf(ctx), previousSsh)
    row = listWorkspaceEnvironments(store).find((r) => r.wsPath === wsPath && r.env === name)
  }
  refreshToolCount()
  state.touch()
  const conn = { dsn: row.dsn, ro: row.ro, ssh: row.ssh, dsnPasswordRef: row.dsnPasswordRef }
  const probe = await probeResult(ctx, subprocess, conn)
  const parts = []
  if (args.readOnly === true) parts.push(currentT('result.readOnlyOn', { env: envName0 }))
  if (sshPlan && sshPlan.ssh === null) parts.push(currentT('result.sshCleared', { env: envName0 }))
  else if (sshPlan && sshPlan.ssh) {
    parts.push(currentT('result.sshSet', {
      env: envName0,
      host: sshPlan.ssh.host,
      port: String(sshPlan.ssh.port),
      user: sshPlan.ssh.user,
      auth: sshPlan.ssh.auth,
    }))
  }
  parts.push(probeSoundText(probe))
  if (promoted) parts.push(currentT('result.promotedNotice'))
  if (!probe.ok && likelyAuthOrConnError(probe.message)) parts.push(currentT('result.authHint', { src: srcId }))
  return { ok: true, text: parts.join(' ') }
}

async function runConfigure(ctx, subprocess, args, exec) {
  if (!state.isEnabled()) return disabledReply()
  const userQuestions = ctx.get('userQuestions')
  const { workspaces, current } = await currentWorkspace(ctx, exec)
  // Target workspace: an explicit argument must MATCH (path or title); a bare
  // call targets the session workspace. There is deliberately no "first
  // workspace" fallback — silently configuring someone else's workspace (and
  // then querying it) is exactly the confusion this resolver exists to stop.
  let target
  if (typeof args.workspace === 'string' && args.workspace.trim()) {
    const wanted = args.workspace.trim()
    target = workspaces.find((w) => w.path === wanted || normalizePath(w.path) === normalizePath(wanted))
      || workspaces.find((w) => w.title === wanted)
    if (!target) {
      return {
        ok: false,
        text: currentT('result.unknownWorkspace', { ws: wanted, list: workspaceListText(workspaces) }),
      }
    }
  } else {
    target = current
    if (!target) {
      return {
        ok: false,
        text: currentT('result.needWorkspace', { list: workspaceListText(workspaces) }),
      }
    }
  }
  const wsPath = target.path
  const envName0 = normalizeEnvName(args.env)
  const srcId = sourceIdOf({ title: target.title, wsPath, env: envName0 })

  // ── security asymmetry (D7): the model may TIGHTEN a safety switch, never
  //    relax it. Turning read-only OFF is a user-only action on the page. This
  //    guard lives on the TOOL path only — the browser's configOp must keep
  //    full freedom, or the user could never turn it off at all. It is checked
  //    BEFORE the rename/copy dispatch so an explicit `readOnly:false` is never
  //    silently absorbed by another branch.
  if (args.readOnly === false) {
    return { ok: false, text: currentT('result.readOnlyUserOnly') }
  }

  // `env` arrives as FREE TEXT from the model, exactly like from the card's input
  // field. A name longer than ENV_NAME_MAX is TRUNCATED into the store key, so a
  // caller that means "a NEW environment" would silently update whichever row
  // happens to share that capped key — and once `normalizeEnvName` (above) has
  // run, the raw text that could tell the two apart is gone. The store refuses
  // such a write, but this path normalizes BEFORE writing, so the check has to
  // happen here, where the raw name still exists. Placed after the security
  // refusals so `dsn` / `readOnly:false` keep their own, more specific answers.
  if (envNameTruncatesOntoExisting(wsPath, args.env)) {
    return { ok: false, text: currentT('result.envNameTruncated', { max: String(ENV_NAME_MAX) }) }
  }

  // ── environment operations that need no connection facts ─────────────────
  const renameFrom = typeof args.renameFrom === 'string' && args.renameFrom.trim() ? args.renameFrom.trim() : ''
  const copyFrom = typeof args.copyFrom === 'string' && args.copyFrom.trim() ? args.copyFrom.trim() : ''
  if (renameFrom && copyFrom) return { ok: false, text: currentT('result.argConflict') }
  if (renameFrom) return await runRename(userQuestions, exec, target, renameFrom, envName0)
  if (copyFrom) return await runCopyFrom(ctx, subprocess, exec, target, copyFrom, envName0)

  // ── read-only / SSH tunnel: resolve the requested options (asking the USER
  //    for any secret) before deciding which flow handles this call.
  const existingOptRow = listWorkspaceEnvironments(store).find((r) => r.wsPath === wsPath && r.env === envName0)
  let sshPlan = { ssh: undefined }
  if (sshRequested(args)) {
    sshPlan = await resolveSshRequest(ctx, exec, existingOptRow ? existingOptRow.ssh : null, args)
    if (sshPlan.canceled) return canceledReply()
    if (sshPlan.error) return { ok: false, text: sshErrorText(sshPlan.error) }
  }
  // `undefined` = "the call said nothing about the tunnel" (keep it), `null` =
  // "remove it". The two must never be conflated by a truthiness test.
  const planSsh = sshPlan && sshPlan.ssh !== undefined ? sshPlan.ssh : undefined
  const wantsOptions = args.readOnly !== undefined || sshRequested(args)
  if (wantsOptions && !hasConnFacts(args)) {
    return await runOptionsOnly(ctx, subprocess, target, envName0, srcId, args, sshPlan)
  }
  // Options requested TOGETHER with connection facts: they are written by the
  // same store write that persists the connection. Any new plaintext secret is
  // encrypted at that write point (see `preparedOpts`), never on a path that may
  // still be cancelled.
  const pendingOpts = pendingOptionsOf(args, sshPlan)

  // ── connection facts: what the user/model supplied so far ────────────────
  // The model may pass what the user already gave in this conversation —
  // non-secret fields from its own parsing, or the raw `dsn` / `password`
  // (only when the user actually supplied them). Nothing here is echoed back
  // in a receipt; a password is stored through the credential path below.
  let dsnInput
  const rawDsn = typeof args.dsn === 'string' ? args.dsn.trim() : ''
  if (rawDsn) {
    dsnInput = parseConnectionInput(rawDsn)
    if (!dsnInput) return { ok: false, text: currentT('result.badDsnInput') }
  }

  const provided = {}
  for (const k of ['type', 'host', 'port', 'database', 'user']) {
    if (typeof args[k] === 'string' && String(args[k]).trim() !== '') provided[k] = String(args[k]).trim()
    else if (dsnInput && dsnInput[k] !== '') provided[k] = dsnInput[k]
  }
  let suppliedPassword = typeof args.password === 'string'
    ? args.password
    : (dsnInput && dsnInput.password ? dsnInput.password : undefined)
  const passwordSupplied = suppliedPassword !== undefined

  // Complete unknown non-secret fields from an existing (auto/saved) row for
  // this workspace × env. Fields the user explicitly answered (including an
  // explicit empty string) are NOT overwritten by stale data.
  let existingRow
  try {
    const envs = await resolveWorkspaceEnvs(subprocess, ctx.get('fs'), wsPath, undefined)
    existingRow = envs.find((r) => r.env === envName0) || undefined
  } catch (e) {
    existingRow = undefined
  }
  const prefill = { ...provided }
  if (typeof args.database === 'string' && args.database.trim() === '') prefill.database = ''
  if (typeof args.user === 'string' && args.user.trim() === '') prefill.user = ''
  if (existingRow) {
    const meta = describeConn(existingRow.dsn)
    const un = dsnUser(existingRow.dsn)
    const old = { type: meta.type || '', host: meta.host || '', port: String(meta.port || ''), database: meta.database || '', user: un || '' }
    for (const k of ['type', 'host', 'port', 'database', 'user']) {
      if (provided[k] === undefined && typeof args[k] !== 'string' && old[k]) {
        prefill[k] = old[k]
      }
    }
  }

  const existingMeta = existingRow ? describeConn(existingRow.dsn) : undefined
  const existingUser = existingRow ? (dsnUser(existingRow.dsn) || '') : ''
  const changedFields = existingRow
    ? ['type', 'host', 'port', 'database', 'user'].filter((k) => {
        const v = provided[k]
        if (v === undefined) return false
        const old = k === 'user' ? existingUser : String((existingMeta && existingMeta[k]) || '')
        return String(v).trim().toLowerCase() !== String(old).trim().toLowerCase()
      })
    : []
  // A user-supplied password is an explicit update even when the endpoint did
  // not change. When only the database name changed, an existing password may
  // be reused for that same account/server (switching databases must not force
  // the user to type the password again).
  let reusedExistingPassword = false
  if (suppliedPassword === undefined && existingRow && changedFields.length > 0
      && !changedFields.some((k) => k !== 'database')) {
    try {
      const effective = await resolveEnvSecrets(credentialsOf(ctx), existingRow)
      const oldPassword = dsnPassword(effective.dsn)
      if (typeof oldPassword === 'string') {
        suppliedPassword = oldPassword
        reusedExistingPassword = true
      }
    } catch (e) {
      // The stored secret is gone: fall through and let the missing-field reply
      // ask for the password; never guess an empty one.
    }
  }
  const passwordKnown = passwordSupplied || reusedExistingPassword

  const existingTarget = existingRow && changedFields.length === 0 && !passwordSupplied ? existingRow : undefined
  // Every probe validates the EFFECTIVE connection: a tunnelled environment
  // must be probed through its tunnel, or the check would prove nothing.
  const connOpts = {
    ro: args.readOnly === true || !!(existingOptRow && existingOptRow.ro),
    ssh: planSsh !== undefined ? planSsh : (existingOptRow ? existingOptRow.ssh : null),
  }

  // ── an existing, unchanged connection: verify in place (zero input) ──────
  if (existingTarget) {
    const existingCheck = await probeResult(ctx, subprocess, {
      dsn: existingTarget.dsn,
      ...connOpts,
      dsnPasswordRef: existingTarget.dsnPasswordRef,
    })
    if (existingCheck.ok) {
      if (pendingOpts) {
        const previousSsh = existingOptRow ? existingOptRow.ssh : null
        setWorkspaceEnvOptions(wsPath, envName0, await preparedOpts(ctx, pendingOpts))
        await releaseSshSecrets(credentialsOf(ctx), previousSsh)
        refreshToolCount()
        state.touch()
      }
      return {
        ok: true,
        text: currentT('result.existingOk', {
          env: envName0,
          conn: connLabel(existingTarget.dsn),
          srcId,
        }),
      }
    }
    return {
      ok: false,
      text: currentT('result.existingCheckFailed', {
        env: envName0,
        conn: connLabel(existingTarget.dsn),
        msg: existingCheck.message,
      }),
    }
  }

  // ── authorized workspace-config scan (only on the user's say-so) ─────────
  if (args.scan === true) {
    const auth = await askUser(userQuestions, exec.agent, exec.signal, [
      {
        id: 'auth',
        header: '授权扫描',
        question: '将扫描工作区项目中的常见数据库配置文件（.env / application*.yml / docker-compose / jdbc.properties 等）' +
          '并读取其中的连接信息（可能包含账号密码）。此操作会读取敏感文件且消耗较多 token，是否授权？',
        options: [
          { label: '授权扫描', description: '扫描后列出候选供你确认（只显示主机/端口/库，密码不显示），确认才持久化' },
        ],
      },
    ])
    const authChosen = answerItemOf(auth, 'auth')
    const authOk = authChosen && authChosen.selected && authChosen.selected[0] === '授权扫描'
    if (!authOk) return { ok: false, text: currentT('result.scanDenied') }

    const budget = { count: 0 }
    const files = walkForCandidates(wsPath, budget)
    if (files.length === 0) return { ok: false, text: currentT('result.scanEmpty') }
    const candidates = []
    for (const f of files) {
      let text
      try {
        const st = statSync(f)
        if (st.size > 64 * 1024) continue
        text = readFileSync(f, 'utf8')
      } catch (e) {
        continue
      }
      for (const c of extractDsnCandidates(f, text)) {
        const rel = f.replace(wsPath, '.').replace(/\\/g, '/')
        candidates.push({ rel, dsn: c.dsn, via: c.via })
      }
    }
    if (candidates.length === 0) return { ok: false, text: currentT('result.scanNone', { n: files.length }) }
    // Labels are ORDINAL and credential-marked: metadata alone cannot tell two
    // credentials for one database apart (see `scanCandidateOptions`).
    const options = scanCandidateOptions(candidates)
    const pick = await askUser(userQuestions, exec.agent, exec.signal, [
      {
        id: 'pick',
        header: '选择连接',
        question: '扫描到以下候选（只显示主机/端口/库，密码不显示；选定后由插件直接读取并持久化），选择要使用的：',
        options: options.map((c) => ({ label: c.label, description: c.description })),
      },
    ])
    const picked = answerItemOf(pick, 'pick')
    const label = picked && picked.selected && picked.selected[0]
    if (!label) return { ok: false, text: '未选择，已取消' }
    const match = options.find((c) => c.label === label)
    if (!match) return { ok: false, text: '选择无效' }
    const previousSsh = existingOptRow ? existingOptRow.ssh : null
    const collected = await preparedDsn(ctx, match.dsn)
    let envName
    try {
      envName = setWorkspaceEnv(wsPath, envName0, collected.dsn, 'collected', {
        ...(await preparedOpts(ctx, pendingOpts)),
        dsnPasswordRef: collected.dsnPasswordRef,
      })
    } catch (e) {
      await releaseDsnSecret(credentialsOf(ctx), collected.dsnPasswordRef)
      throw e
    }
    await releaseSshSecrets(credentialsOf(ctx), previousSsh)
    await releaseDsnSecret(credentialsOf(ctx), existingOptRow && existingOptRow.dsnPasswordRef)
    refreshToolCount()
    state.touch()
    const sound = await connCheckText(ctx, subprocess, {
      dsn: collected.dsn,
      ro: args.readOnly === true,
      ssh: planSsh !== undefined ? planSsh : null,
      dsnPasswordRef: collected.dsnPasswordRef,
    })
    return {
      ok: true,
      text: currentT('result.scanPicked', {
        env: envName,
        srcId: sourceIdOf({ title: target.title, wsPath, env: envName }),
      }) + ' ' + sound,
    }
  }

  // ── still missing something? Return the missing FIELDS to the model ──────
  // No "full DSN vs fields vs scan" mode dialog: the model already has a
  // conversation with the user, so it asks for just the gaps and calls again.
  const typeNow = String(prefill.type || '').toLowerCase()
  const missing = []
  if (!typeNow) missing.push('type')
  if (!String(prefill.host || '').trim()) missing.push('host')
  if (typeNow !== 'sqlite') {
    // Empty is NOT a valid answer for these two: dbhub's MySQL DSN needs a real
    // database name, and an empty account is rejected by the database. A blank
    // stays a missing field so the model has to ask again.
    if (!String(prefill.database || '').trim()) missing.push('database')
    if (!String(prefill.user || '').trim()) missing.push('user')
  }
  if (missing.length > 0) {
    const labels = missing.map((k) => currentT('field.' + k)).join('、')
    let text = currentT('result.needConnFields', { fields: labels })
    if (missing.includes('database')) text += '\n' + currentT('result.needDatabaseHint')
    if (missing.includes('user')) text += '\n' + currentT('result.needUserHint')
    if (typeNow !== 'sqlite') text += '\n' + currentT('result.passwordOptionalHint')
    if (!provided.type && !provided.host) {
      let scanCount = 0
      try { scanCount = walkForCandidates(wsPath, { count: 0 }).length } catch (e) { scanCount = 0 }
      if (scanCount > 0) text += '\n' + currentT('result.scanReadyHint', { n: String(scanCount) })
    }
    return { ok: false, missing, text }
  }

  // ── enough facts: probe the candidate assembled from them ────────────────
  const candidateDsn = typeNow === 'sqlite'
    ? buildDsnFromParts(prefill)
    : buildDsnFromParts({ ...prefill, password: suppliedPassword === undefined ? '' : suppliedPassword })
  const candidateCheck = typeNow === 'sqlite'
    ? undefined
    : await probeResult(ctx, subprocess, { dsn: candidateDsn, ...connOpts })
  if (candidateCheck && !candidateCheck.ok) {
    const msg = candidateCheck.message
    const runtimeMissing = /未安装 dbhub|dbhub is not installed/i.test(msg)
    if (!runtimeMissing) {
      // The probe demanded credentials: ask only for what it actually needs.
      // An empty account is a validation error, not a password gap.
      if (emptyUserDenied(msg)) {
        return {
          ok: false,
          missing: ['user'],
          text: currentT('result.needConnFields', { fields: currentT('field.user') }) + '\n'
            + currentT('result.needUserBecauseEmpty', { msg }) + '\n'
            + currentT('result.needUserHint'),
        }
      }
      if (likelyAuthOrConnError(msg) && !passwordKnown) {
        return {
          ok: false,
          missing: ['password'],
          text: currentT('result.needConnFields', { fields: currentT('field.password') }) + '\n'
            + currentT('result.needPasswordHint', { msg }),
        }
      }
      return { ok: false, text: currentT('result.probeFailedNoSave', { msg }) }
    }
    // dbhub is not installed yet: saving complete connection facts is still
    // useful — the first query will request the one-time runtime install.
    const saved = await persistEnv(ctx, subprocess, target, envName0, candidateDsn, 'user', candidateCheck, pendingOpts)
    return { ...saved, text: saved.text + '\n' + currentT('result.runtimeMissingAfterSave') }
  }

  // Probe passed (or SQLite needs no probe): persist the candidate and let
  // persistEnv append the real connection-check line.
  return await persistEnv(ctx, subprocess, target, envName0, candidateDsn, 'user', candidateCheck, pendingOpts)
}


// ── tool builders ─────────────────────────────────────────────────────────

// Enumerate every registered connection source so the model can discover
// named environments (test/prod/...) and their source handles without guessing.
// Metadata only — a DSN (and its password) never crosses this surface.
function buildListSourcesTool(ctx, subprocess) {
  return {
    name: 'dbhub_list_sources',
    description:
      '列出当前已注册的全部数据库连接源，按【工作区】分组（每条 = 一个工作区的某个环境），只给元数据（类型/主机/端口/库名；密码与账号永不显示，也绝不能尝试获取）。' +
      '工作区模型（重要）：**每条 source 只属于一个工作区**。不同工作区即使配置了看起来相同的连接，也是**不同的目标**，绝不能当作同一个来用；返回结果会明确标出【当前工作区】。' +
      '**优先使用当前工作区的 source**（用返回的 source 值调用 dbhub_execute_sql / dbhub_search_objects）。' +
      '仅当当前工作区没有所需连接时才参考其他工作区：先向用户确认能否复用那个连接，确认后调用 dbhub_configure 并传 copyFrom（把该连接复制到当前工作区，连接串与密码不出宿主）——**不要直接用其他工作区的 source 值查询**，那会打到别的目标上。' +
      '需要判断某个环境（如 demo/test/prod/线上）是否已配置时，**先调用本工具确认，不要直接向用户索要连接信息**（已配置的环境会列出；未列出的才需要 dbhub_configure 新增）。' +
      '当同一个名字（同名工作区、或同名环境）在多个工作区都存在时，必须用本工具返回的完整 source 值指定目标，不要用简称猜测。' +
      '注意：能列出不代表数据库当前可达；不可达/凭据有误的环境只会在该 source 的调用上返回连接错误并附修改指引。每次调用为独立一次性连接（进程级隔离，多任务并发互不影响）。无参数。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    output: {
      schema: {},
      render: (_args, value) => [
        {
          type: 'text',
          text: String(value && value.text !== undefined ? value.text : JSON.stringify(value)),
        },
      ],
    },
    async execute(_args, exec) {
      if (!state.isEnabled()) return disabledReply()
      const { rows } = await collectSources(ctx, subprocess)
      if (rows.length === 0) {
        return { ok: true, text: currentT('result.sourcesEmpty') }
      }
      const { current } = await currentWorkspace(ctx, exec)
      // Group by workspace so the model reads the ownership FIRST: a flat list
      // let two workspaces' look-alike connections blur into one another.
      const groups = []
      const byPath = new Map()
      for (const r of rows) {
        let g = byPath.get(r.wsPath)
        if (!g) {
          g = { title: r.title, path: r.wsPath, rows: [] }
          byPath.set(r.wsPath, g)
          groups.push(g)
        }
        g.rows.push(r)
      }
      const localGroup = current ? byPath.get(current.path) : undefined
      const others = groups.filter((g) => !localGroup || g.path !== localGroup.path)
      const rowLine = (r) => currentT('result.srcRow', {
        env: r.env,
        badge: r.persisted ? currentT('result.badgeSaved') : currentT('result.badgeAuto'),
        ro: r.ro ? '｜' + currentT('result.badgeReadOnly') : '',
        conn: connLabel(r.dsn),
        src: r.source || '?',
        srcId: sourceIdOf(r),
      })
      const blocks = [currentT('result.sourcesIntro', { n: String(rows.length), m: String(groups.length) })]
      if (localGroup) {
        blocks.push(currentT('result.wsCurrentHead') + '\n' + currentT('result.wsGroup', { title: localGroup.title, path: localGroup.path }) + '\n' + localGroup.rows.map(rowLine).join('\n'))
      } else {
        blocks.push(currentT('result.wsNoCurrent'))
      }
      if (others.length > 0) {
        blocks.push(currentT('result.wsOtherHead') + '\n' + others
          .map((g) => currentT('result.wsGroup', { title: g.title, path: g.path }) + '\n' + g.rows.map(rowLine).join('\n'))
          .join('\n'))
      }
      return { ok: true, text: blocks.join('\n\n') }
    },
  }
}

function buildConfigureTool(ctx, subprocess) {
  return {
    name: 'dbhub_configure',
    description:
      '在某个工作区配置/更新一个数据库连接（持久化）。参数：workspace（工作区路径或标题，省略 = 当前会话工作区；给错会报错并列出可用工作区，不会自动换一个）、env（环境名，默认 default，支持中文如 线上/测试；多个环境各有独立 source）、' +
      'type/host/port/database/user（连接字段）、password / dsn（用户在本会话里已经给出的密码 / 完整连接串原文；见下）、scan（授权扫描工作区）、renameFrom（改名）、copyFrom（从其他工作区复制连接）。' +
      '工作区模型（重要）：**每条连接只属于一个工作区**，不同工作区的相似连接是不同目标。默认只操作当前会话工作区；需要操作别的工作区时必须显式传 workspace。' +
      '对话优先（重要）：先看用户本会话的消息里已经给了哪些连接信息，直接作为参数传入（可从 `jdbc:mysql://host:3306/db?user=...&password=...` 或 URL 里提取；不方便拆时把原文放 dsn）。缺什么只问什么（可一次问完，也可逐个问），**绝不重复询问已知字段**，不要先让用户去设置页，也不要用“输入完整 DSN 还是填写分项”的模式选择问题开头。**用户没说的字段就省略那个 key，不要替用户填，更不要从其他工作区的连接元数据里猜。**' +
      '凭据：只有用户在本会话里已经直接给出密码 / 完整连接串时，才可以原样传 password / dsn（password 可为空字符串 = 用户确认无密码）。不要猜测或编造，也不要把它们写进给用户的文本；插件只在宿主侧使用，回执与列表绝不回显。' +
      '调用后的回执若说还缺字段（missing）：只向用户问缺的那些，用户回答后把**全部已知字段**一起再次调用。**空字符串不是“留空沿用 / 默认值”：database 和 user 必须是从用户那里得到的真实值（MySQL 等连接需要库名，空账号会被拒），不能传 database:"" 或 user:"" 占位。** 只有用户明确说没有密码时，password:"" 才表示“无密码”。' +
      '试连：字段齐了插件会自动试连——成功就直接持久化并返回 source 值（无需弹窗）；失败回执会写原因和还能改的字段；dbhub 尚未安装时也会先保存，并提示首次查询会请求一次安装授权。' +
      '扫描：只有用户同意扫描当前工作区的配置文件时才传 scan:true（插件仍会请求授权）；回执提到可扫描文件时再向用户提议。' +
      '重要：若所需环境（default/prod/dev/test…）**已经配置过**（先用 dbhub_list_sources 确认，能看到全部已注册环境与 source 值），**不要向用户索要连接信息，也不要重复调用本工具**——直接用 dbhub_execute_sql / dbhub_search_objects。仅当某环境查询报连接/凭据错误需更新、或确实要新增未配置的环境时才调用本工具；要复用别的工作区的连接时先用 copyFrom。' +
      '用户切换数据库时，可直接传 database=新库名（同主机的已有密码会沿用）；也可以不改配置，在查询里用全限定表名。' +
      '当某个 source 的查询因凭据/连接错误失败时，可调用本工具更新该环境的连接。' +
      '**环境选项（只读 / SSH 隧道）**：只给选项类参数（readOnly / sshHost / sshPort / sshUser / sshAuthKind / sshKeyPath / sshProxyJump / sshOff）而不给连接信息时，只改这条已存在环境的选项，不会碰连接串；' +
      'readOnly:true = 开启环境只读（dbhub 会拒绝写操作，返回 READONLY_VIOLATION）；**readOnly:false 会被拒绝**（关闭只读只能由用户在配置页操作，模型只能开不能关）。' +
      'SSH 隧道（1.4.0+）：sshHost 请填域名或 IP（无点号的裸名会被 dbhub 当 ~/.ssh/config 别名解析），目标库地址仍取自连接串（要写"从跳板机看过去"的地址）；' +
      'sshAuthKind=key 需要 sshKeyPath（给了路径就按无口令处理；私钥口令由用户在界面里填「密钥口令」，不会问模型），sshAuthKind=password 的密码**只能由用户在弹窗输入**（绝不要尝试传入密码/口令）；sshOff:true 解除隧道（保留连接与只读）。多跳跳板（ProxyJump 多个）不支持。' +
      '只读/隧道在宿主侧翻译成 dbhub 的一次性 TOML 配置（文件不含任何秘密）。若该环境是自动发现、未保存的连接，设置选项时会顺带把它持久化并告知；若没有任何连接信息可用，会返回需要先提供连接。',
    parameters: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: '工作区路径或标题；省略 = 当前会话工作区（必须精确匹配，否则报错并列出可用工作区）' },
        env: { type: 'string', description: '环境名（如 prod/dev/test/线上/测试）；默认 default，多个环境各自拥有独立 source；改名时这里传新名字' },
        renameFrom: { type: 'string', description: '把该工作区已存在的环境（旧名字）改名为 env；连接与凭据原样保留，密码不经模型' },
        copyFrom: { type: 'string', description: '要复制的来源：其他工作区的 source 值（或「工作区标题/环境名」「source 值」）；插件在宿主侧复制到本工作区的 env，连接串与密码不经模型' },
        type: { type: 'string', enum: ['mysql', 'postgres', 'mariadb', 'sqlite', 'sqlserver'], description: '数据库类型；能从用户给的连接串 / 端口推断就推断' },
        host: { type: 'string', description: '主机地址；不知道就先问用户' },
        port: { type: 'string', description: '端口，可省略' },
        database: { type: 'string', description: '数据库名；必填真实库名（dbhub 的 MySQL 等连接不接受空库名）。不知道就省略这个键（不要猜，也不要从其他工作区的连接里抄），回执会提示你问用户' },
        user: { type: 'string', description: '账号；必填真实账号（空账号不是“沿用当前值”，会被拒绝）。不知道就省略这个键，回执会提示你问用户' },
        password: { type: 'string', description: '用户在本会话里给出的数据库密码原文（用户确认没有密码时传空字符串）。只在用户已给出时传入；插件只在宿主侧使用，绝不回显' },
        dsn: { type: 'string', description: '用户在本会话里给出的完整连接串原文（URL / JDBC 都行）。只在用户已给出时原样传入；插件解析并只在宿主侧使用，绝不回显' },
        scan: { type: 'boolean', description: '用户同意扫描当前工作区的数据库配置文件时传 true（插件仍会先请求授权）；不要未经用户同意传' },
        readOnly: { type: 'boolean', description: '开启该环境的只读模式（true = dbhub 拒绝写操作）。关闭只读请传 false——会被拒绝，须由用户在配置页操作' },
        sshHost: { type: 'string', description: 'SSH 隧道主机（域名或 IP；不要填 ~/.ssh/config 里的别名）' },
        sshPort: { type: 'string', description: 'SSH 隧道端口，默认 22' },
        sshUser: { type: 'string', description: 'SSH 登录用户' },
        sshAuthKind: { type: 'string', enum: ['key', 'password'], description: 'SSH 认证方式：key（密钥）或 password（密码，密码由用户在弹窗输入）' },
        sshKeyPath: { type: 'string', description: 'SSH 私钥文件路径（如 ~/.ssh/id_ed25519）；非敏感。给了路径即按无口令处理，私钥口令由用户在界面里填' },
        sshProxyJump: { type: 'string', description: '单跳 ProxyJump（[user@]host[:port]）；多跳不支持' },
        sshOff: { type: 'boolean', description: '解除该环境的 SSH 隧道（保留连接与只读设置）' },
      },
      required: [],
    },
    // NO `timeoutMs`: this tool waits for a HUMAN (the password / DSN dialog).
    // A tool-level timeout aborts `exec.signal`, and the approval service turns
    // an aborted signal into `'cancelled'` — the user then sees "the AI refused"
    // two minutes after the dialog appeared, just because they were busy
    // elsewhere. The machine work here is bounded by its own probes instead.
    output: {
      schema: {},
      render: (_args, value) => [
        {
          type: 'text',
          text: String(value && value.text !== undefined ? value.text : JSON.stringify(value)),
        },
      ],
    },
    async execute(args, exec) {
      return runConfigure(ctx, subprocess, args, exec)
    },
  }
}

export function registerCoreTools(ctx, subprocess) {
  try {
    const def = buildConfigureTool(ctx, subprocess)
    const disposer = ctx.tools.register(def)
    coreDisposers.set('dbhub_configure', disposer)
  } catch (e) {
    console.error('[dsh-dbhub-live] register dbhub_configure failed: ' + String((e && e.message) || e))
  }
  try {
    const def = buildListSourcesTool(ctx, subprocess)
    const disposer = ctx.tools.register(def)
    coreDisposers.set('dbhub_list_sources', disposer)
  } catch (e) {
    console.error('[dsh-dbhub-live] register dbhub_list_sources failed: ' + String((e && e.message) || e))
  }
  // Source tools: ONE declaration per operation, routing by the `source`
  // argument (constant tool count regardless of workspace × env).
  const sourceDefs = [
    {
      name: 'dbhub_execute_sql',
      description:
        '在指定数据源上执行 SQL。source 必填：数据源标识，先调用 dbhub_list_sources 查看全部可用值与对应环境（结果按工作区分组，标出【当前工作区】）。' +
        '工作区规则：每个 source 只属于一个工作区，**优先用当前工作区的 source**；仅当当前工作区没有所需连接时，才先向用户确认并调用 dbhub_configure 的 copyFrom 把其他工作区的连接复制到当前工作区，**不要直接用其他工作区的 source**（那是另一个目标）。' +
        '同名工作区/同名环境同时存在时，必须使用 dbhub_list_sources 返回的完整 source 值。' +
        'sql：要执行的 SQL（多语句用 ; 分隔）。' +
        '**结果行数**：默认按插件设置里的「默认返回行数」截断（默认 0 = 不限制）；需要更多或更少时传 maxRows（正整数 = 本次每语句最多几行；0 = 本次完全不限，省略 = 用默认设置）。' +
        '结果被截断时，回执**首行**会明确写出本次上限、每条语句的原始行数，以及可用 maxRows 覆盖。' +
        '**导出**：需要把结果落盘或交给用户下载时传 export（csv / json）——结果行会写成本机文件，回执只给摘要与文件绝对路径（大结果不占模型上下文）。导出**默认不受该环境的行数上限限制**（导出就是"我要全部"），只有显式传 maxRows 才按它截断（截断提示照旧出现在首行）；写文件失败会退回普通内联结果并附一句说明，不会让本次调用失败。' +
        '每次调用为独立一次性连接（进程级隔离：多任务并发互不影响；连接信息含密码由插件在宿主侧解析，结果只标注主机/端口/库）。' +
        '环境可能被用户设为**只读**（dbhub 拒绝写操作并返回 READONLY_VIOLATION）：命中时回执会附引导，关闭只读只能由用户在配置页操作。' +
        '**会话权限也会生效**（由用户在输入框里选择）：会话为「仅可查看」时写语句会被插件直接拒绝（不会连库）；为「工作区内修改」时写操作会先弹窗请用户确认，用户拒绝则本次不执行；读语句始终放行。' +
        '某环境数据库不可达或凭据有误时，仅该次调用返回错误并附「更新凭据」指引（用 dbhub_configure，密码由用户输入）。' +
        '**数据库访问唯一途径**：本插件已配置的连接一律走 dbhub_* 工具——不要用 psql/mysql/sqlite3 等命令行客户端、脚本、驱动或其它数据库插件直连这些库，' +
        '也不要为了连库去宿主机上寻找或调用这类可执行文件；只读环境被拒（READONLY_VIOLATION）后同样不得换途径完成写入。' +
        '本插件不支持或没有配置过的库，用用户安装的其它数据库插件即可。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '数据源标识（来自 dbhub_list_sources），按环境选择测试/生产' },
          sql: { type: 'string', description: '要执行的 SQL（多语句用 ; 分隔）' },
          maxRows: {
            type: 'integer',
            description: '本次调用的行数上限（每条语句最多返回几行）：正整数 = 只保留前 N 行；0 = 本次完全不限制；省略 = 用插件设置里的「默认返回行数」。结果被截断时回执首行会说明。',
          },
          export: {
            type: 'string',
            enum: ['csv', 'json'],
            description: '把本次语句的结果行写成宿主机上的本地文件，回执只返回摘要与文件绝对路径（不再内联行数据）：csv = 每条语句一个文件（RFC 4180，UTF-8 无 BOM）；json = 一个文件装全部语句（{source, statements:[{sql,rows,count}], exportedAt}，不含连接串）。省略 = 不导出。**导出默认不受「默认返回行数」限制**，只有显式传 maxRows 才按它截断（截断提示照旧）。写文件失败时退回普通内联结果并附一句说明。',
          },
        },
        required: ['source', 'sql'],
      },
      // NO `timeoutMs` — the write-approval dialog lives inside this tool. The
      // 60s deadline this used to carry aborted the signal mid-dialog and the
      // service reported `cancelled`, so a prompt the user simply had not seen
      // yet became "the AI was refused" (real session logs: every cancelled
      // dbhub approval sits at exactly 60s). Bounds stay where they belong:
      // MCP_INIT_TIMEOUT_MS / MCP_CALL_TIMEOUT_MS / probe budgets.
      output: {
        schema: {},
        render: (_args, value) => [
          { type: 'text', text: String(value && value.text !== undefined ? value.text : JSON.stringify(value)) },
        ],
      },
      async execute(args, exec) {
        return runSourceTool(ctx, subprocess, 'execute_sql', args, exec)
      },
    },
    {
      name: 'dbhub_search_objects',
      description:
        '在指定数据源上搜索数据库对象（表/视图/列/索引等）。source 必填（见 dbhub_list_sources；每条 source 只属于一个工作区，优先用当前工作区的，不要拿其他工作区的 source 当同一个用）。' +
        '注意：dbhub 的 search_objects 仅对 sqlite 开放（🔒），MySQL/PostgreSQL 等请用 dbhub_execute_sql 直接查（如 SHOW TABLES）。' +
        '每次调用为独立一次性连接（进程级隔离，多任务并发互不影响）。',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: '数据源标识（来自 dbhub_list_sources）' },
          object_type: { type: 'string', enum: ['schema', 'table', 'view', 'column', 'procedure', 'function', 'index'], description: '对象类型' },
          pattern: { type: 'string', description: 'LIKE 模式' },
          schema: { type: 'string', description: '限定 schema' },
          table: { type: 'string', description: '限定表（需 schema）' },
          detail_level: { type: 'string', enum: ['names', 'summary', 'full'], description: '详细程度' },
          limit: { type: 'integer', description: '最大结果数' },
        },
        required: ['source', 'object_type'],
      },
      timeoutMs: 60000,
      output: {
        schema: {},
        render: (_args, value) => [
          { type: 'text', text: String(value && value.text !== undefined ? value.text : JSON.stringify(value)) },
        ],
      },
      async execute(args, exec) {
        const mcp = {}
        for (const k of ['object_type', 'pattern', 'schema', 'table', 'detail_level', 'limit']) {
          if (args[k] !== undefined && args[k] !== null) mcp[k] = args[k]
        }
        return runSourceTool(ctx, subprocess, 'search_objects', { source: args.source, ...mcp }, exec)
      },
    },
  ]
  for (const def of sourceDefs) {
    try {
      const disposer = ctx.tools.register(def)
      coreDisposers.set(def.name, disposer)
    } catch (e) {
      console.error('[dsh-dbhub-live] register ' + def.name + ' failed: ' + String((e && e.message) || e))
    }
  }
  refreshToolCount()
}
