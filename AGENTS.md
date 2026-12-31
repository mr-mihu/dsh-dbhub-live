# AGENTS.md — dsh-dbhub-live

> 本仓库的 AI/维护者入口：**这里只记结论**（规则、常量、命令、门禁）。原因与踩坑过程见 [doc/ARCHITECTURE.md](doc/ARCHITECTURE.md)，操作步骤见 [doc/DEVELOPMENT.md](doc/DEVELOPMENT.md)（调试）/ [doc/CLIENT.md](doc/CLIENT.md)（客户端半）/ [doc/RELEASE.md](doc/RELEASE.md)（发布）/ [doc/DESENSITIZE.md](doc/DESENSITIZE.md)（脱敏），改动前要核查的联动清单见 [doc/IMPACT-MATRIX.md](doc/IMPACT-MATRIX.md)。业务需求 [doc/REQUIREMENTS.md](doc/REQUIREMENTS.md)，用户文档 [README.md](README.md)。

## 定位

DSH host 插件（Node ESM）+ Web client 插件：把 dbhub（Bytebase 的数据库 MCP 服务器）接入 DSH。两个性质：**凭据不回显**（DSN/密码只在宿主侧使用；只有用户本人在对话里已经给出的凭据可经 `dbhub_configure` 的 `password` / `dsn` 传回，任何回执 / 列表 / 视图都不回显）+ **一次性进程**（每次调用 spawn 一条 dbhub，跑完即杀）。附配置页（设置 → DBHub 数据库工具 / 侧边栏 / 插件页「配置」）：连接管理、连接测试、SSH 层独立测试、环境级只读、SSH 隧道、版本与更新检查；5.2 起三套布局（弹窗 / 宽屏 / 小屏）。

## 仓库结构

```
lib/          host + 客户端实现（模块地图见 ARCHITECTURE）| test/ 单测 | scripts/ 门禁脚本
release-test/ 版本矩阵实测 | doc/ 文档 | .github/ CI | cordis.patch.yml bundle patch | .env 本地脱敏黑名单
```

模块一览、各文件职责在 [doc/ARCHITECTURE.md](doc/ARCHITECTURE.md#模块地图)。

## 红线（结论）

### 凭据不回显
- **用户已经给出的凭据可以经模型传回**：只有 `dbhub_configure` 声明 `password` / `dsn`，且只应在用户本会话里已经直接给出时原样传入（`dsn` 可为 URL / JDBC，由 `parseConnectionInput` 解析；只有用户明确说没有密码时 `password:''` 才表示无密码）。不得猜测、编造，也不得主动让用户把密码发到普通聊天里。其它三个工具不得声明这类参数。
- 插件产生的一切可见文本（结果 / 列表 / 标签 / 错误 / stderr / 诊断）一律过 `connLabel` 或 `scrubSecrets`；`dbhub_configure` 回执、缺失字段提示、探连错误里也不得回显用户传入的 `password` / `dsn`。
- 模型可见文本（结果/列表/标签/错误/stderr/诊断）一律过 `connLabel` 或 `scrubSecrets`；清洗要折叠任意 URL 连接串的整个 userinfo → [原因](doc/ARCHITECTURE.md#凭据不回显边界)。
- `connLabel` 是**结构性闸门**：只有 `new URL()` 真正解析成功的串才被信任（`Server=…;pass=…`、Go 风格 `u:secret@tcp(…)`、JDBC 属性后缀、裸路径一律 → 本地化占位 `result.unknownConn`，绝不回显原串）；解析成功的值再过两条 path 闸门——含 `@`（userinfo），或含 key 命中 `/pass|pwd|secret|token|auth|cred/i` 的 `k=v` 对 —— 命中即占位。**不要用密码关键词表代替它**，也不要加"字段里 includes 密码"的判据（会杀掉 `postgres:postgres@…/postgres` 这类正常标签）。`decodeURIComponent` 必须兜底（失败用原串）、`connLabel` 整体 try/catch：单条坏行不得让整份列表抛错 → [原因](doc/ARCHITECTURE.md#凭据不回显边界)。
- `runAdhoc` 的结果**首行 prefix 与正文一起过 `scrubSecrets`**（含调用方传入的 `label`）。
- 卡片写命令的补丁**只带元数据**（`op/path/title/env/from/ro/source`）：`/op` 响应里没有 `dsn`、没有 `ssh`；镜像要的 DSN 由 `mirrorPatchOf` 从 store 回读（`publishFast` 只喂宿主内存）。
- 仍只经界面的秘密：SSH 密码 / passphrase、配置页 `configOp` 的连接串。门禁 `test/zero-knowledge.test.mjs` + `test/chat-configure.test.mjs`。

### 对话优先的 dbhub_configure（6.3 起）
- **不再有模式选择弹窗**：旧流程"输入完整 DSN / 填写分项 / 扫描"整块已删；也没有 `ask-credentials` 弹窗。缺少连接事实时 `runConfigure` 返回 `{ ok:false, missing:[...] }` + 可行动的文本，由模型在对话里只问缺项（`result.needConnFields` / `need*Hint`）。模型把答案带回来时**要一起传全部已知字段**。**空字符串不是“留空 = 沿用/默认值”**：`database` / `user` 为空（无论省略还是显式传 `""`）仍算 missing，必须向用户要真实值——MySQL 需要真实库名，空账号会被拒；只有用户明确说没有密码时 `password:''` 才是有效的“无密码”。没有注册所给值时，提示文字也不得出现“留空（使用默认库/空账号）”这种选项。
- **`password` / `dsn` 是合法入参**（只有 dbhub_configure 有）：`dsn` 由 `parseConnectionInput` 解析（URL、`jdbc:mysql://…?user=&password=`、`jdbc:postgresql://`、SQLite、JDBC SQL Server 分号串）；解析不了 → `result.badDsnInput`，不回显原文。传进来的密码只经 `preparedDsn`/`persistEnv` 的凭据路径落库，**回执 / 列表 / 日志一律不回显**（测试用 `SECRET` canary 钉住）。
- **必需字段**：type / host / database / user（SQLite 只要 type+host）。缺失时回执给 `missing`，不发起探连。字段齐 → 自动试连：成功 → `persistEnv`；probe 说需要凭据 → `missing:['password']`（空账号被拒 → `missing:['user']`）；其它失败 → `result.probeFailedNoSave`（无写入）。**没有"改走完整录入"的兜底弹窗**。
- **dbhub 未安装**（`未安装 dbhub` / `dbhub is not installed`）：完整事实照样 `persistEnv` 并附 `result.runtimeMissingAfterSave`；首次查询再由 `ensureDbhubRuntime` 请求一次安装授权。别让 runtime 缺失退回旧模式弹窗。
- **同主机的库切换**：只改 `database` 时 `runConfigure` 用 `resolveEnvSecrets(existingRow)` 取回旧密码拼新 DSN（`dsnPassword`），不让用户重输；host/type/port/user 任一变了才不沿用。
- **扫描只在用户同意时**：`scan:true` 才进旧扫描流程（仍先 `askUser` 授权、候选确认）。无连接事实的缺失回执只在 `walkForCandidates(wsPath,{count:0}).length>0` 时附 `result.scanReadyHint`——空工作区绝口不提扫描。扫描后的持久化/连线仍走既有路径。
- **`decideConfigureStep` / `argsChangedEndpoint`** 已不在 tools 里使用；`config.mjs` 中保留导出仅为兼容旧的纯函数测试（新流程测试 `test/chat-configure.test.mjs`，旧的 `configure-options` / `configure-ssh` 仍过）。改 `dbhub_configure` 的 schema 或文案时同步 `test/zero-knowledge.test.mjs`（现在只钉"只有 configure 声明 password/dsn"，不再断言它们不存在）。

### 一次性进程
- `resolveSource` 解 DSN → `runAdhoc` 起一条 `dbhub --transport stdio`，跑完 terminate。**无常驻服务**（无指纹 / mtime / 空闲回收 / respawn / 孤儿清理 / 配置重启）→ [原因](doc/ARCHITECTURE.md#一次性进程的理由)。
- **每个请求都必须有请求级超时**：`MCP_INIT_TIMEOUT_MS = 15s`（`initialize`）/ `MCP_CALL_TIMEOUT_MS = 120s`（`tools/call`，**挂死探测不是查询预算**）。唯一其它取消源 `exec.signal` 只在用户取消/轮次中断时触发；超时 → `code:'MCP_TIMEOUT'`、立刻 `terminate()` 该条 dbhub、临时 TOML 照常删、回执走 `result.mcpTimeout`（错误文本只带方法名与毫秒数，不带参数）。
- **等人工具不得声明工具级 `timeoutMs`**：`dbhub_configure`（口令/DSN 弹窗）与 `dbhub_execute_sql`（写授权弹窗）都不设。`defineTool({timeoutMs})` 到点会 abort `exec.signal`，approval 把 abort 折成 `cancelled`——用户只是没顾上看弹窗，两分钟后就被判成「拒绝」并让模型以为工具坏了（真实会话日志里被取消的 dbhub 授权全部卡在整 60s，正是 `execute_sql` 原来的 60000）。不设不会失守：机器侧仍由 `MCP_INIT_TIMEOUT_MS` / `MCP_CALL_TIMEOUT_MS` / 探针预算兜底，用户中断（Esc）照常走 abort。不等人的 `dbhub_list_sources`（30s）/ `dbhub_search_objects`（60s）保留上限。门禁 `test/tool-timeouts.test.mjs`。
- **上限与解码**：stdout 用 `StringDecoder('utf8')` 累积解码（`String(chunk)` 会把跨 64KiB 边界的中文切成 `U+FFFD`），行用片段数组而非 `buf +=`（32MB 单行 3.6s 同步拷贝）；超 `MAX_LINE_BYTES = 8 MiB`（单行）/ `MAX_RESPONSE_BYTES = 64 MiB`（累计）→ `code:'MCP_TOO_LARGE'` + 终止本次调用。
- **pending 的 key 是字符串 id**（`String(msg.id)`，number 与字符串回包都能匹配）；`handle.stdin` 必须挂 `'error'` 监听（写已关闭管道 → `settleAll`，否则是 uncaught）；`waitForExit` 返回 `false` 要再 `terminate()` 一次并 `warnOnce`（不含路径）。
- **运行时只有两条来源**：用户自装（PATH / mise）或**一次经用户同意**的固定版本安装（`DBHUB_PINNED_VERSION = '2.2.0'`，见「dbhub 运行时」）。任何路径都不得在用户未同意时启动安装：boot 只探测已有可执行文件，工具侧缺件时经 `approval.request` 问一次（`ensureDbhubRuntime`），拒绝就回可行动文案。安装 npm 也必须 drain stdout 且有总超时（`DBHUB_INSTALL_TIMEOUT_MS = 180s`）：stdout 无人读 → 64KiB 管道写满 → 安装永不退出 → `installingDbhub` 永不落 → 本会话 dbhub 永久不可用。
- 能力探测按 `exe + mtimeMs` 进程内缓存（`lib/capability.mjs`）：每次 TOML 调用重扫 6 个候选 × 6 层 + `readFileSync` 是不必要的；命中返回**副本**，调用方改不动缓存。
- `waitForExit` 的等待也是**有界**的（`EXIT_WAIT_MS = 5s`）：逃出受管进程组的后代会让它永不 settle，超时按 `false` 处理（再杀一次 + 只警告一次）。
- `MAX_RESPONSE_BYTES` 是**每个客户端一生累计**：单次超过 64 MiB 的合法导出会被 `MCP_TOO_LARGE` 切断，这是有意的取舍（宁可明确失败，也不把宿主内存吃满）。
- 工具恒 4 个：configure / list_sources / execute_sql / search_objects；不为工作区×环境注册工具。
- `apply()` 只注册工具 + `startBackgroundBoot` bookkeeping；dbhub 解析发生在每次调用（`runtime.json` 缓存）；无数据源照常启动。

### dbhub 运行时（固定版本 + 单次审批）
- **版本是常量**：`lib/runtime.mjs` 的 `DBHUB_PINNED_VERSION = '2.2.0'` + `DBHUB_PACKAGE`，安装串 `DBHUB_INSTALL_SPEC` 恒为 `<包>@<版本>`。**没有任何开关能改它**（没有 `dbhubPackage` 选项、没有 `DSH_DBHUB_PACKAGE`），也没有 `latest`、没有 `^`/`~` 范围。升级 = 改常量 + 重跑实测，随插件发版。
- **安装只在用户同意后发生，入口两个**：① `ensureDbhubRuntime(ctx, subprocess, exec)`（tools.mjs）先 `resolveDbhubExe`（持久化路径 → mise → PATH），缺件才 `approval.request` 问**一次**（`approval.installReason` 写明包名、版本、体积），`allowed-once` 之后才 `installDbhub`；拒绝 / `unavailable` / `never` / 子代理无父会话 → 本地化拒绝文案（`result.installDenied` / `installNoApproval` / `installDelegatedNoChannel`），**零下载**。② 设置页 / 插件详情页 / 启用引导的安装按钮发 `{op:'dbhubInstall', registry?}`，**点击即同意**，不经 approval。`runOp` 调 `startRuntimeInstall` 立即返回、**不等 npm**（HTTP 写超时 90s 小于安装预算 180s，重载也能看到进度）；`runtimeInstall` 是 `createHostCore` 的内存状态 `{phase:'installing'|'success'|'failed', channel, startedAt, finishedAt, error}`（进程退出回到 idle，不持久化），以 JSON 放在 `/state` 的 `dbhubInstall`，客户端 `runtimeOf` 解析；现有 1.5s `/state` 轮询让所有入口一致显示。失败可重试；**默认源失败后 UI 才提供显式 npmmirror 重试**（`DBHUB_NPMMIRROR_REGISTRY` → 本次 `--registry`），普通安装不加 `--registry`，沿用 npm registry / `.npmrc` / 代理。
- **boot 不安装**：`startBackgroundBoot` 只 `resolveDbhubExe` 探测已有二进制（`DBHUB_NOT_INSTALLED` 只打一行日志），能力探测因此永远不触发网络。
- **没有自动更新**：`maybeRefreshDbhub` 已删除，`updateIntervalDays` 选项与设置项一起删除；`runtime.json` 的 `dbhubInstallAt` 只作时间戳展示。
- **安装形状**：`npm install @bytebase/dbhub@<固定版本> mysql2 pg mssql mariadb --prefix <RUNTIME_DIR> --no-save --omit=optional`。四个驱动是**直接根**，所以 `--omit=optional` 丢不掉它们；`oracledb` / `cpu-features` / AWS SDK 因此不进树——`cpu-features` 要 node-gyp，`oracledb` 有 install 脚本，而 pnpm 11+ 默认 `strictDepBuilds: true`，带脚本的依赖会让**插件安装**本身失败。
- **状态可见**：`/state` 的 `dbhubRuntime`（`pinnedVersion` / `installSpec` / `present` / `managed`）由 `dbhubRuntimeInfo()` 只读计算，`dbhubInstall` 是宿主内存里的本次安装进度（见上）；设置页的「技术详情」显示「固定在 {spec}；已安装 / 尚未安装（首次查询时会请求一次授权）」。读它不安装、不探测。
- **用户自装优先**：PATH / mise 的 dbhub 永远先被采用，且永不被替换；`isAutoManagedExe()` 只用来判断「是不是我们装的那份」。
- **0.3.x 插件页入口**：client 另注册 `plugins.bundle.activation`（key `dsh-dbhub-live`）、`plugins.detail.badge` 与 `plugins.detail.actions`（后两者仅在 `subject.kind === 'bundle' && subject.pkg.name === 'dsh-dbhub-live'` 时渲染）。三个组件都只读同一个 `face` 快照，只有用户点击按钮才发 `dbhubInstall`；旧 DSH 没有这些 slot 时注册回调不触发，设置卡片与侧边栏入口仍工作（最低 0.2.1 不变）。

### 执行路径
- `ro === true || ssh != null` → 临时 `--config`；其余走 `--dsn`。
- TOML 里秘密只写 `${DSH_DBHUB_SEC_*}` 占位符，真值走子进程 env；**引用集合 == env 键集合**（`test/toml.test.mjs`）。
- `tomlString` 转义**全部** TOML 禁止的字符：`\\ " \r \n \t` 之外还有 C0 控制符与 DEL（`\b`/`\f` 用短转义，其余 `\uXXXX`）。裸控制符让整份文档不可解析，而 dbhub 的报错不指名字段——一个控制符会伪装成「隧道坏了」（`test/toml.test.mjs`）。
- `[[tools]]` 是白名单：只读必须写**两条** → [原因](doc/ARCHITECTURE.md#一次性toml的由来)。
- 版本门槛：**本插件安装并实测的是 2.2.0**；自装的 1.4.0+ 仍可用（TOML 方言就按它写的），`< 1.0.0` 拒绝（`result.dbhubTooOld`）；不生成未实测写法。
- 临时文件在 `$DSH_HOME/storages/dsh-dbhub-live/tmp/`：`finally` 尽力删 + boot 时 `sweepTempToml()`。

### 环境选项（只读 / SSH / 结果行数上限）
- store：`credentials.json` 顶层 `{ [wsPath]: { environments: { [env]: { dsn, dsnPasswordRef?, source, updatedAt, readOnly?, ssh?, maxRows? } } } }`；`ssh = {host,port,user,auth,keyPath?,passphrase?,password?,passwordRef?,passphraseRef?,proxyJump?}`。**秘密默认不写这个文件**：新写入只落 `ssh.passwordRef`/`ssh.passphraseRef`（`DSH_DBHUB_SSH_<8–12 位小写十六进制>`）与 `dsnPasswordRef`（`DSH_DBHUB_DSN_<8–12 位小写十六进制>`），随机、与工作区/环境名无关，值在 DSH 凭据库里；只有凭据服务不可用时才回退明文（见「秘密与凭据库」）。**`dsn` 字段永远不含口令**：URL 形态存 `scheme://user@host/...`，属性形态（`Server=…;Password=…`）存 `Password=${DSH_DBHUB_DSN}` 占位符。
- `setWorkspaceEnv(..., opts?)`：opts 缺省**保留** readOnly/ssh/maxRows；`{readOnly:false}` / `{ssh:null}` / `{maxRows:0}` 才是删除。`opts.dsnPasswordRef`：合法 ref = 采纳、`null` = 删除、**缺省 = 只有 `dsn` 逐字节未变时才保留**（换了 DSN 绝不能继承旧口令引用——那会把旧口令拼进一条新的连接）。`setWorkspaceEnvOptions` 只改选项不碰 DSN。
- 模型传 `readOnly:true` 允许、`false` 拒绝（`result.readOnlyUserOnly`，拦截在 `runConfigure`）。
- `handleConfigOp`：`add` / `set` / `rename` / `remove` / `test` / `options` / **`reorder` / `move` / `copy`**（后三个见「顺序与复制」）；`options` 可带 `newEnv`（改名+改选项原子）；行不存在时提升为持久化行（`source:'promoted'`）。实现在 `applyOptionsOp`。
- **`options` 无选项字段且无 `newEnv` = 零写入**：不调 `setWorkspaceEnvOptions`（它会推进 `updatedAt` 并重写文件），直接返回 `{patches:[], noop:true}`；只有改名时补丁仅含 `rename`。空补丁写成一次"编辑"会让"最近改动时间"失去意义。
- **test op 的 `ssh:null` 是信息，不是缺省**：`testOpHasOptions` 按「键存在」判断（`op.ssh && …` 的旧判据会把"清隧道后点测试"打回已存行，探的还是被删掉的隧道），`testProbeOptionsOf` 的三态（null / 对象 / 缺省）不变。SSH 层测试的空 `host`/`user` 在**卡片**就拦下（`adv.testSshNeedFields`）——开关打开时 `connDraftOf` 恒返回对象，旧 `if (!ssh)` 是死分支。
- 扫描候选标签 = **序号 + 是否含密码**（`scanCandidateOptions`）：`connLabel` 只有元数据，同库两条不同凭据会撞成同一标签，"用 prod 那条"可能落库 dev 的 DSN；标签回传即选择键，必须唯一（`test/scan-candidates.test.mjs`）。
- 秘密字段「留空 = 保持原值」（写 ref 不变、不 unset）；`auth==='key'` 且无已存路径时落 `DEFAULT_SSH_KEY_PATH = '~/.ssh/id_ed25519'`；载荷统一走 `connDraftOf` / `withConnDraft`。
- 卡片不回显秘密，所以 `add`/`set` 在写之前也要 `mergeSshOptions(op.ssh, 已存行.ssh)`（与 `options` 同款）；规范化失败 → `result.badSsh` 报错，**不许静默清除隧道**。合并+校验必须发生在**改名之前**（已存行按 `findRow(renameFrom || env)` 取），否则隧道非法时行已改名、回执却说「未做任何修改」（半写）。`ssh` 为任何非 null 值都要校验（含 `''`），不能只在真值时校验。
- `renameWorkspaceEnv` 返回 `{ name, collided, renamed }`：落到已存在的环境必须先确认（`{confirm:true}` / 卡片 `overwrite:true`），未确认则 `renamed:false` 且零写入；`newEnv` 空 = 不改名（不会归一成 `default`）。**冲突判据是 `collided === true`**——用 `!renamed` 会把「改到自己的名字」（`{renamed:false, collided:false}`）误报成「目标环境已存在」；同名 = 无需改名，继续后续写入。`copyFrom` 覆盖已有环境同样先问，且选项取自**源行**（源行没有的只读/隧道即清掉）。
- 描述符 `{dsn, ro, ssh, dsnPasswordRef?}`：**执行/探连前必须用 `resolveEnvSecrets(credentialsOf(ctx), row)` 解析 SSH ref 与数据库口令 ref**（每次操作重新解析、不缓存；SSH 解析失败 → `result.sshSecretMissing`、数据库口令解析失败 → `result.dsnSecretMissing`，两者都**不 spawn dbhub**，绝不退化成空口令）。`probeConnection` 验有效连接，`probeSshTunnel` 只验 SSH 层（`SSH_LAYER_RE` → 断；否则 `DB_LAYER_RE` / 指名转发目标 → 通；都没有 → unknown）。探连的 ssh 三态：`null` = 用户解除隧道（按无隧道探）/ 对象 = 表单在编辑（先与已存行 merge）/ **缺省 = 卡片三项全空**（`connDraftOf` 不发 `ssh` 键，此时用已存行的隧道——否则探的是裸连接，不是会保存的那条）。
- 预算 `PROBE_TIMEOUT_MS = 25s` / `PROBE_TIMEOUT_SSH_MS = 45s` < 客户端看门狗 30s/60s；宿主兜底 = 预算 + 500ms → [原因](doc/ARCHITECTURE.md#环境选项与执行预算)。
- UI 落点：行内 `.dbh-rochip`（点击发 `{op:'options', readOnly}`）；SSH 只进 tooltip；**每环境的行数输入已移除**（默认返回行数 `defaultMaxRows` 是全局设置，见「设置项」）。见 [doc/CLIENT.md](doc/CLIENT.md)。
- **结果行数上限只留全局**：设置项 `defaultMaxRows`（`lib/options.mjs`，整数，默认 `0` = 不限）。**每环境的值已弃用**——存储层的 `maxRows` 字段保留兼容（老数据可读写、`0`/`null` 仍是显式 delete），但**不参与任何判定**，卡片也不再提供输入框：每个数据源单独设上限没有真实使用场景，一个全局兜底 + 单次调用覆盖就够了。非法值（负数/小数/非数字/NaN）在 `options.validatePatch` 抛 `code:'badMaxRows'`（**零写入**，到不了 `applyPatch`）→ 卡片 `result.badMaxRows`。**裁剪发生在插件侧**（`capExecuteSqlText`，纯函数）：dbhub 的 `max_rows` 在静态 `[[tools]]` 里、`--dsn` 路径根本没有 TOML，单次调用改不了它，所以插件拿到结果文本后自己裁。只裁 `statements[i].rows` 数组（加 `truncated:true`/`shown:N`，**保留原 `count`**、不二次序列化行值），并在结果**首行**加一条本地化提示（写明本次上限、原行数、「可用 maxRows 覆盖」）；**JSON 解析失败或结构不符一律原样返回**。执行侧优先级 = 调用参数 > 全局设置（`resolveRowCap(args, options.get('defaultMaxRows'))`），参数 `0` = 本次完全不限；`dbhub_execute_sql` 的 `maxRows` **只用于本次裁剪，绝不透传给 dbhub**。门禁 `test/max-rows.test.mjs` + `check:ui` `[48]`。

### 顺序与复制（拖拽排序 / 跨工作区移动 / 复制数据源）
- **顺序是每工作区一个 `order: string[]`**（`credentials.json` 的 workspace entry 上，与 `environments` 平级）：只含**已持久化**的环境名。自动发现/未 promote 的行**不在 `order` 里**，界面按名称序追加在末尾；对这些行发 `move`/`copy` 会 `code:'unknownEnv'`。理由：把临时行写进顺序会让下次扫描后顺序漂移，`reorder` 的"排列"校验也无法稳定成立。
- `workspaceOrderOf(environments, rawOrder)` 是唯一读取点（存储顺序优先、未知/重复丢弃、遗漏按名称序补齐），`normalizeStore` 对 `order` 只做清洗（字符串、trim、去重）。
- 三个写入器：`reorderWorkspace(ws, order)`（必须是当前持久化名的**精确排列**，否则 `badOrder` 零写入）、`moveWorkspaceEnv(from, env, to, index)`、`copyWorkspaceEnv(ws, env, newEnv?)`。既有写入器同步维护顺序：`setWorkspaceEnv` 新名**追加末尾**、`renameWorkspaceEnv` **原位替换**、`removeWorkspaceEnv` 移除——漏一处列表就会跳。
- **移动的原子性**：先做完所有校验（源行存在、目标可建、目标同名冲突→`envCollision`、索引夹取到 `[0,len]`），内存里删源 + 插目标 + 改两份 `order`（源空了整条 entry 删除），**只调一次 `saveStore`**。不存在"已离开 A、还没到 B"的中间态；`toWorkspace` 必须是**已注册工作区**（否则 `unknownWorkspace`），不会回退到第一个工作区。
- **复制共用秘密引用**：`copyWorkspaceEnv` 不调 `creds.set`，把 `dsnPasswordRef` 与 `ssh.*Ref` **原样**带过去；释放在通过全 store 引用计数（`releaseSecretRefs`）——删原行不动副本、删副本不动原行，**最后一条持有者**才 unset。副本 `source:'copy'`、**不抄 `maxRows`**、不抄未知字段；名字 `-copy-1/-copy-2…`（长名先缩 stem 再拼，避免截断后撞回源名），显式 `newEnv` 撞名 → `envCollision`。
- `/state` 的**每一行**都带该工作区的 `order`（扁平数组结构没有分组对象，分组取 `rows[0].order`）；没有持久化行的工作区不带该键。补丁只带元数据：`reorder` → `{op:'order',path,title,order}`，`move` → `remove` + `add(target,index)`，`copy` → `add`（最终名字在 `patches[0].env`）。`applyRowPatch` 把 `op:'order'` 当 no-op（顺序在 summarize 时从 store 派生）。
- 客户端：拖拽手柄只在**已持久化**行出现；排序控件（名称/最近更新）**优先于**存储顺序，回到"默认"才用 `order`。触屏不显示拖拽手柄，改用上移/下移（同样发 `move`）。门禁 `test/order-ops.test.mjs`。

### 设置项（全局，经设置表单写入 prefs）
- 三个数值/文本设置与既有开关同一条写路径（`POST /options` → `options.applyPatch`），非法值在 `validatePatch` 拒绝并**零写入**：`batchConcurrency`（1–8，默认 2，`badConcurrency`）、`defaultMaxRows`（≥0，默认 0，`badMaxRows`）、`exportDir`（字符串，默认 `''`，不可写时 `badExportDir`）。
- 客户端在设置条**第二行**渲染（窄屏/弹窗是竖排行，同一个 `cfgField()` 工厂）；**没有"保存"按钮**——`onBlur` 与 `Enter` 各提交**该字段一个键**（「改完即生效」），旁边就地显示「保存中… / 已保存 ✓」（1.6s 自清），失败走既有 `.dbh-writefail` 并回滚到宿主值。本地预校验用 `parseConcurrency`/`parseGlobalRows`，非法时只显示一句 `cfg.badConcurrency`/`cfg.badRows` 且**不发请求**；`exportDir` **不在客户端预判**（能不能写只有宿主的 `prepareExportDir` 探针说了算）。导出目录带 `?`（悬停/点击展开说明）、「默认」（写空串）、「选择」（走平台 `remote.directoryPicker.pick()`，服务缺失时按钮不渲染）。
- `batchConcurrency` 每次渲染读一次（`batchConcurrencyOf(value)`），批量测试跑起来后再改设置**不影响在途批次**。

### 结果导出（CSV / JSON）
- **形态**：插件没有结果卡片可挂按钮，导出是**工具参数**——`dbhub_execute_sql` 的可选 `export: 'csv' | 'json'`；省略时行为逐字节不变。命中时把这条 SQL 的**结果行**写成本机文件，回执**只给摘要 + 文件绝对路径**（不再内联行数据）——大结果因此不占模型上下文。与 `maxRows` 一样，`export` **绝不透传给 dbhub**。
- **行数上限**：导出**默认绕过全局 `defaultMaxRows`**（导出就是"我要全部"）；只有调用方**显式传 `maxRows`** 才按它截断，并沿用既有截断提示语义（`result.rowsTruncated` 仍是回执首行，`count` 仍保留原值）。不设 `export` 的路径完全不变（`resolveRowCap`）。
- **多语句**：csv = **每个 statement 一个文件**（`…-1.csv`、`…-2.csv`…）；json = **一个文件**装整个 `{source, statements:[{sql,rows,count}], exportedAt}` 载荷（**不含 DSN**，`count` 取 dbhub 原值）。
- **落盘**：默认 `join(DATA_DIR, 'exports')`；目录 `0o700`、文件 `0o600`（沿用 `tightenStorageModes` 的约定，Windows 靠 profile ACL）。写入用 `flag:'wx'`——同名**绝不覆盖**，同一秒的再次导出自动加 `-2` 后缀。文件名 = `<sourceId 的 ASCII 安全化>-<yyyymmdd-hhmmss>-<seq>.<csv|json>`，时间戳取 **UTC**（跨时区可复现）；安全化 = `[A-Za-z0-9_-]` 原样、其余按 UTF-8 字节百分号转义（`/`→`%2F`、`\`→`%5C`、`.`→`%2E`，所以不可能出现路径分隔符、`..`、控制字符或虚线转义），超 `EXPORT_STEM_MAX = 64` 时留可读头 + `shortHash(原名)`，`con`/`nul` 等 Windows 保留名加 `_` 前缀（`test/export.test.mjs` 用 `../`、`\`、中文、emoji、200 字符钉住）。
- **导出目录 `exportDir`（配置项，默认 `''`）**：`''` = 上面的默认目录；非空 = 用户指定目录。`~` / `~/` / `~\` 展开到用户 home；**相对路径按 `$DSH_HOME` 解析**（不是工作区——同一个配置必须在所有工作区指同一处）。解析是纯函数 `resolveExportDir`（export.mjs，规范化并去掉尾分隔符——Windows 上 `<盘符>:\dir\` 与 `…\dir` 是同一目录），导出调用点在 `tools.mjs` 的 `exportReceiptText` 里把解析结果作为 `dir` 传给 `writeExportFiles`（**export.mjs 不读 options**，避免反向依赖）。
  **校验发生在保存路径**（`options.applyPatch` → `prepareExportDir`，不是每次导出）：`mkdirSync(dir,{recursive,mode:0o700})` + 写探针文件 `<dir>/.dsh-dbhub-write-test-<pid>-<rand>`（0o600）再删掉；任一步失败 → 抛 `code:'badExportDir'`（带 `stage`/`detail`(fs code)/`path`，message 已本地化，路径是用户自己填的所以可以给）→ **零写入**（`exportDir` 校验在改动任何字段之前）。**只要 `exportDir` 出现在保存载荷里就校验**（值没变也探针）：这表示"用户正在提交这个设置"，所以目录暂时不可用（U 盘 / 网盘掉线）时设置区的保存会被明确拒绝——一条可行动的拒绝，好过静默接受一个坏路径。这是**业务性拒绝**：bridge 的 `/options` 回 200 `{ok:false,error}`，卡片用 `.dbh-writefail` 显示原因；**未捕获异常仍是 500**（不能把"崩了"和"填错了"混成一种）。`cordis.yml` 钉死的坏目录在 boot 的 `adoptConfig` 里只 `warnOnce` 一次（只带 code），沿用当前值，不得让启动失败。导出时目录消失/不可写 → **走的仍是 fail-soft**（退回内联结果 + 提示），不重试、不抛。
  `/state` 的 `exportDir` 就是配置值（空串 = 默认），来自 `options.snapshot()`。
- **CSV 方言**：列集合 = 所有行 key 的**并集、按首次出现顺序**（不排序，否则与数据库列序不一致）；`null`/`undefined` → 空串、对象/数组 → `JSON.stringify`、布尔/数字 → `String`；含 `,` `"` `\r` `\n` 的字段（含表头）双引号包裹、内部 `"` 双写；行尾 `\r\n`、文件末尾**不加**多余空行；**默认不加 BOM**（`csvTextOf(rows, {bom:true})` 才加）。零行结果没有列名可写 → 空文件。
- **fail-soft**：回执不是文档形状（JSON 解析失败/结构不符）或写文件失败（权限/磁盘）→ 退回**不含导出**的那份回执（仍按 `resolveRowCap(args, 环境值)` 截断的内联结果），并追加一句本地化 `result.exportFailed`（含错误码）；**绝不让一次成功的查询变成失败**。`setExportFsHooks` 是唯一测试缝（生产恒用 node:fs），`test/export.test.mjs` 用它钉住这条路径。
- **零知识**：摘要与 JSON 载荷只有 source 句柄 / 行数 / 路径 / SQL 与行值——**没有 DSN、主机、账号**。文件本体落在本机数据目录，不进对话上下文。
- **不自动清理**：导出文件与连接数据同目录、同生命周期（删 `$DSH_HOME/storages/dsh-dbhub-live` 即清空），插件不主动删除，用户按路径自行清理。

### 秘密与凭据库（SSH 口令 + 数据库口令）
- 秘密值只存 **DSH 凭据服务**（`ctx.get('credentials')`，可选服务；默认实现落 `$DSH_HOME/.credentials.yaml`，由 DSH 管理，**插件不自己读写该文件**）。store 只留三类引用：`ssh.passwordRef` / `ssh.passphraseRef`（`DSH_DBHUB_SSH_<8–12 位小写十六进制>`）与 `dsnPasswordRef`（`DSH_DBHUB_DSN_<8–12 位小写十六进制>`），**随机生成、与工作区/环境名无关**（改名不重新键化，重名不串号）；ref 名不是秘密，可以出现在日志里。
- **写入顺序是安全属性**：add / set / options / `copyFrom` / 扫描落库都先把新明文交给 `encryptSshSecrets` / `encryptDsnPassword`（`creds.set(ref, value)` **成功**之后才返回只带 ref 的结果），再写 store。凭据服务缺失或 `set` 抛错 → 保持明文（旧布局，连接不受影响）+ `warnOnce` 一条不含值/路径的警告。**不要在 store 写入器里同步调凭据服务**（`config.mjs` 是纯模块，命令层负责这一步）。
- **DSN 口令拆分（纯函数，写入/迁移时）**：`splitDsnPassword(dsn)` 只做两种形态——URL 的 authority `user:password@`（**按原始文本切片**，保留 `user@`，口令段连编码一起存，绝不在编解码之间来回转）与属性串 `Password=` / `Pwd=` / `Passwd=`（任意大小写；值 token 原样更换为 `${DSH_DBHUB_DSN}`）。**安全闸门**：`joinDsnPassword(split.dsn, split.password)` 必须**逐字节**还原原串，否则放弃拆分、保持原样并 `warnOnce('dsn-unsplit', log.dsnUnsplit)`（不含值/路径）。同一属性串里有多个不同口令值、URL 尾部又带 `;password=`（一个 ref 表达不了两处）一律放弃；已经是占位符的串不再拆。宁可少拆一条，也不能拼出一条对不上的 DSN。
- **拼装（每次操作）**：`resolveEnvSecrets(credentialsOf(ctx), row)` 先按 `dsnPasswordRef` 取出值并 `joinDsnPassword` 拼回，再解析 SSH ref；**不缓存**（DSH 的契约是每次操作重新解析）。任一 ref 在但 `resolve` 无值/拼不回去 → `result.sshSecretMissing` / `result.dsnSecretMissing` 本地化报错，**不 spawn dbhub / 不跑探连**，绝不退化成空口令（那会伪装成认证失败）。明文只在宿主内存/子进程里，**不得进 view / patch / 日志**。
- **迁移幂等**：boot 的 `migrateSecrets(credentialsOf(ctx))`（fire-and-forget，不阻塞 boot；`migrateSshSecrets` 是兼容别名）把老明文行搬进凭据库，SSH 口令与 DSN 口令**各自独立**判断：已有对应 ref 的行直接跳过（重复运行不产生新 ref、不重复写）；服务缺失/写失败 → 保留明文、只警告一次。改写前重读**当前**行，避免覆盖并发写入。
- **生命周期**：`removeWorkspaceEnv` 之后 `releaseSshSecrets` / `releaseDsnSecret` 释放不再被任何行引用的 ref（best-effort；**共用 ref 不动**）。`copyFrom` 复制源行的 ref（同一秘密，不新建；源行是未保存的自动发现行时才就地拆分）；`rename` 不动 ref；替换 DSN / 覆盖副本后释放旧 ref（写入失败已 mint 的新 ref 也释放，不留孤儿）。秘密字段「留空 = 保持原值」= 不覆盖 ref、不 unset。
- **降级可见**：某行口令没能拆分（形态不安全 / 凭据服务缺失）时，`/state` 行只带一个布尔 `passwordUnsplit: true`（**没有口令、没有 ref**），卡片在环境名 tooltip 里用既有提示位说明「仍保存在本地连接文件」。门禁 `test/cred-store.test.mjs` / `test/dsn-secret.test.mjs`。

### 会话权限闸门（写操作）
- `dbhub_execute_sql` 尊重**会话输入框的权限模式**；插件的「环境只读」开关含义**不变**（仍由 dbhub 的 `[[tools]] readonly` 硬拒绝，插件只给「需用户在设置里关闭」的引导）。两者是独立属性，闸门**只可能更严**，绝不放宽 dbhub 的拒绝（R59：插件不取代上游判定）。
- 组合：环境只读**开** → 闸门不介入（任何会话模式下都不 spawn 前拒绝）；环境只读**关** → 会话「仅可查看」= 本地拒绝（不 spawn dbhub / 不写临时 TOML / 不写 store）、「工作区内修改」= 写语句**每次**弹窗一次（只有 `allowed-once` 算授权）、「完全权限」= 直接执行；读语句四种组合一律直接执行。
- **判定依据是「这个会话自己声明的档位」，不是 `resolve()` 折出来的有效模式**：`sandboxPolicy.overrideOf(session)`（即主输入框那个预设写进会话日志的值）优先；只有会话**从未声明**过（`overrideOf` 返回空）才回落到 `resolve({session})`。**有声明就必须照它判**——「完全权限」在 DSH 里配的是授权策略 `never`，插件若还去问，`ApprovalService.decide()` 会在派发前直接回 `'rejected'`，表现就是「完全权限下所有写入都被拒」。这是 6.1 修掉的真 bug（`test/permission-gate.test.mjs` 的「DECLARED」三条钉住）。
- **子代理按同一份声明判**：DSH 委派时把父级的 `sandbox/mode` 以 `source:'delegation'` 写进**子会话自己的日志**（`child-agent.mjs` 第 253 行），所以父级「完全权限」→ 子代理也「完全权限」→ 直接执行、**不看父会话是否还在运行**。不要为了「继承」去读父会话的实时状态：那份状态在父轮次结束后就拿不到了，而日志里的声明永久有效。
- **子代理的弹窗只能挂在父会话上**：DSH 把每个子会话的授权策略 pin 成 `never`，`user-questions` 也直接拒绝 `origin==='subagent'` 的调用方；在子会话上 `approval.request` 会登记一张**没人看得见**的卡片，一直挂到工具超时。所以「工作区内修改」下的子代理写入要把 `agent` 换成 `agents.get(header.parentSession)`（委派者），文案走 `approval.writeReasonDelegated`（明说这是子任务发起的）。委派者已不在（父轮次已结束 / 已 detach）→ **立刻**回 `result.writeDelegatedNoChannel`，绝不空等。
- **目标策略是 `never` 时不要发请求**：`approval.overrideOf(route.agent.session) === 'never'` 表示对方**永远不弹窗**，`request()` 会同步回 `'rejected'` 而不派发。此时回「没有授权通道」（`result.writeNoApproval` / `result.writeDelegatedNoChannel`），不要把它报成「用户拒绝了」——那是在替用户编造一个它没做过的决定。
- **闸门位置**：`runSourceTool` 里 `base === 'execute_sql'` 的分支、`runAdhoc` **之前**（源句柄已解析，才能读到该环境的 `ro`）。因此 `dbhub_search_objects`（`base !== 'execute_sql'`）与 `dbhub_configure`（根本不走 `runSourceTool`）完全不受影响。
- 写判定是**纯函数** `classifySql(sql)`：剥前导空白/注释 → 按顶层 `;` 拆语句（`'…'`/`"…"`/反引号/注释里的 `;` 不算；`\'` 与 `''` 要处理）→ 首关键词白名单 `SELECT/SHOW/DESCRIBE/DESC/EXPLAIN/VALUES/TABLE/PRAGMA`，`WITH` 向后扫过配平括号找主语句且必须 `SELECT`；其余（含无法识别的开头）一律写。**任一条写 → 整次写**；空/只有注释 = 读。**宁可误判成写**。MySQL 可执行注释 `/*!…*/` 的正文参与判定（只丢标记与版本号），否则是一条真实绕过。
- 选项 **`sandboxPolicy`**（`ctx.get` 就地取）：`resolve({ session })` 取 `mode`。服务缺失（无头/SDK）**不设闸**；`resolve()` 抛异常同样不设闸并只 `warnOnce` 一次（文案不含 DSN/路径）。未知 mode 按「不设闸」处理（不替会话发明规则）。
- 选项 **`approval`**：`request({ agent, toolName, ...(callId !== undefined ? {callId} : {}), reason, displayReason, signal })`。`rejected`/`cancelled` → 「用户拒绝」拒绝；`unavailable` → 「当前会话不允许弹窗确认（从不询问）」拒绝；服务缺失或 `request` 抛异常（不在开启的轮次里）→ **fail closed** + `warnOnce` 一次。拒绝路径**零 spawn / 零临时文件 / 零 store 写**。
- 弹窗文案 `approval.writeReason`：**用卡片上的说法指认连接**（**先给端点 `connLabel(dsn)`**——`mysql://host:port/db`，用户判断"在哪执行"只靠这个——再用 `approvalWhereOf` 给 `「<工作区标题> · <环境>」`，`default` 环境不重复、无标题才回退句柄）+ **语句类型关键词** + 语句前 `APPROVAL_SQL_HEAD_MAX = 48` 字符（过 `scrubSecrets`）。**不许只给 source 句柄**——那是要求用户去设置页比对 id 才能回答一个破坏性操作；`reason` 同时进会话日志，所以**不得整段回显语句**，也不得出现**账号/口令**（主机与库名必须显示：那是用户确认"是不是这台库"的唯一依据，`connLabel` 已经剥掉 userinfo）。拒绝文案必须写明下一步，并禁止改用命令行/脚本/其它插件绕过。
- 依赖图不变：两个服务都是 `ctx.get` 运行时取的**可选服务**，没有新增 import；`policy` 仍是叶子。门禁 `test/permission-gate.test.mjs`。

### source 身份
- 每条 source 只属于一个工作区，同名不同区是不同目标；`sourceIdOf(row)` 是唯一构造点（`<标题slug>_<路径哈希>[_<envSlug>]`）。
- `envSlug`：`default` 裸值 / 纯小写 ASCII 且名即 slug 时原样（`prod`/`test`/`dev`，**逐字节不变**）/ 其余（`PROD`、`Prod`、`dev!`、`!!!`、名字被长度上限截断）一律 `<slug>-<shortHash(原名)>`，非 ASCII 仍 `env-<hash>` → [原因](doc/ARCHITECTURE.md#envslug事故)。
- **id 必须单射**：投影是有损的（大小写折叠、`!!!`→空、`@*`→`env`），两个不同环境名落到同一句柄时 `resolveSource` 恒返回 `{ambiguous}`，模型对**两条连接都不可达**。所以只保留「名 == slug」的可读句柄，其余全部加短哈希；`prod-<hash>` 永不等于 `prod`。
- **截断冲突拒绝**：`normalizeEnvName` 按 `ENV_NAME_MAX = 64` 截断，两个不同的长名会共用同一个 store key。写入侧（`setWorkspaceEnv` / `renameWorkspaceEnv` / **`setWorkspaceEnvOptions` / `removeWorkspaceEnv`**）在「截断改变了名字 且 目标 key 已存在」时抛 `code:'envNameTruncated'`，**不静默合并两条连接**，也**不得改动那条别人的行**（65 字符名曾经通过只读开关改掉 64 字符行的 `readOnly`、通过删除把它删掉）；卡片/模型侧各有一份本地化文案（`result.envNameTruncated`）。**卡片与模型路径都要自查**：两条命令层都会先把名字归一化，所以 `applyOptionsOp` 与 remove 分支在归一化**之前**用 `envNameTruncatesOntoExisting(ws.path, op.env)` 按**原始**入参判断（否则 raw 名字已被截断、store 无从区分；`dbhub_configure` 同理）。仅长度上限受此保护——`prod ` 与 `prod` 仍是同一行（卡片回传的就是显示名）。已存在的超长行改用截断后的名字更新。门禁 `test/source-identity.test.mjs` / `test/configop-safety.test.mjs`。
- `resolveSource`：**只认精确句柄**（规范 id、`<标题>[_<env>]` 等展示形式、环境名、工作区路径、行号），再按当前会话工作区消歧，最后 `{ambiguous}` 澄清——**不按列表顺序猜，也没有子串/前缀回退**。旧 `wanted.includes(k.id)` 让 `app_ab12_dmeo`（错拼）命中基础行并返回 default 的 DSN；近似句柄必须是「未找到」。除精确 id 外只额外接受 `<baseId>_<envSlug>`（该 env 真实存在）。门禁 `test/resolve-source.test.mjs`。
- **工作区目录必须兼容 workspace v3（DSH 0.4.0-alpha.1 起）**：`listWorkspaces` 先取实时 `registry.environments.mainDirectory(w.defaultEnvironmentId)`，再读 `workspace.json` 的 `environments[defaultEnvironmentId].resources` 里第一个 `dir`；旧版 `workspace.path` 继续支持。不要只读 `workspace.path`——那会让所有已存连接在新版 DSH 里消失。门禁 `test/workspace-v3.test.mjs`。
- `dbhub_configure` 不回退 `workspaces[0]`（`result.unknownWorkspace` / `result.needWorkspace`）；跨区复用走 `copyFrom`。

### 状态通道
- 一个发布核心 `createHostCore`，**唯一通道**：`connection.fetch` 的 `/api/dsh-dbhub-live/{state,enabled,options,op}`。0.1.x 的 settings 命名空间通道已随 0.1.x 支持一起删除。
- **每条 summary 行带 `alias`**（`collect.mjs` 的 `assignConnectionAliases` 是唯一实现点，`summarizeRows` 把它写进 `/state` 的 `workspaces`）：环境名在**所有工作区**里唯一时就是它，否则 `<工作区>_<环境>`，仍撞名再确定性追加 `-2`/`-3`；按 `title+env+path` 排序分配，**与扫描顺序无关**；非空、不含空白、不含 `@`。别名只是显示/手打短名，身份仍是不可变的 `srcId`。
- 客户端 `inject` **只能 `["slots"]`**；`settingsScope` 不注入也不探测（0.2.x 已删除该服务，注入它会让整个浏览器半区永久 pending）→ [为什么](doc/ARCHITECTURE.md#状态通道与inject根因)。
- 注入回调内服务必须 `ctx.get(...)` 就地取。
- view：`{enabled, phase, toolCount, lastError, mode}` + `{showSidebarEntry, announceAccessPolicy, batchConcurrency, defaultMaxRows, exportDir, capabilities, dbhubRuntime, workspaces, testResult, opNotice}` + `{pluginVersion, dshVersion, runtime, update}`。`dbhubRuntime` 是**只读状态**（`pinnedVersion`/`installSpec`/`present`/`managed`），卡片据此显示「运行时固定在哪一版、装没装」，读它不安装、不探测。**DSN 只从浏览器流向 Host。**

### 部署开关与连接管理
- `lib/options.mjs` 唯一持有开关；Config 值经 `options.configValuesOf` → `applyPatch(..., {persist:true})`；`entryIdOf(ctx)` 运行时解析行 id；不绕过 `applyPatch`。
- 页面只见元数据（`collectSources` → `latestSummaries`）；增删改改名走 `configOp`；`renameFrom` 让「改名 + 改连接」原子。
- 写前先问（`requestWrite` / `envCollision` / `normalizeEnvForCompare` → `dbh-warncard`）→ [原因](doc/ARCHITECTURE.md#覆盖门为什么先问)。
- 被拒的写命令必须有回执：`handleConfigOp` 把失败原因（找不到工作区 / 空 DSN / 改名冲突 / 非法隧道）写进 `opNotice` 一次性发布，卡片 `.dbh-notice` 显示；部分失败时**已落地的补丁照发**（不再 `return []`）。
- 即时回推：`handleConfigOp` 返回补丁并 `publishFast`；`reportTest` 只 `publishMirror`；扫描单飞 + 补丁重放；`rename` 补丁幂等 → [原因](doc/ARCHITECTURE.md#即时回推与扫描单飞)。
- test op 三档快路径 `resolveTestDsn`（store → 卡片缓存 → walk）；失败不写 store/lastError/phase；`kind:'ssh'` 只验 SSH 层。
- 诊断取尾部 600（`diagnosticTail`），前缀 `【SSH 层】/【数据库层】/【插件层】`；页面只认自己派发的 nonce → [原因](doc/ARCHITECTURE.md#诊断为什么取尾部)。

### 版本与更新
- 最低支持 DSH 0.2.1，由 **`package.json` 的 `engines.dsh: ">=0.2.1-0"`** 强制：DSH 在安装/激活阶段就拒绝低版本运行时，插件自己**不再判版本、不再弹"版本过低"警告**（`DSH_MIN_SUPPORTED` / `dshTooOld` / 那条卡片已删除）。**必须写 `-0`**：DSH 把 `0.2.1-rc.2` 当 `0.2.1`，写 `>=0.2.1` 会把实测支持的 rc 版本挡在门外。`/state` 只保留 `dshVersion` 作展示，不是门。
- `{op:'updateCheck'}` 在 `runOp` 中先于 `handleConfigOp` 拦截；不改行、不写 store。门禁 `test/meta.test.mjs` / `test/update.test.mjs`。
- `checkedAt` **只由成功结果推进**：失败只写 `error` 并保留旧 `latest`，不动复用窗口——失败也推进等于把下一次重试推到整个 throttle（30 分钟）之后，网络已恢复而卡片还在报错（`test/update.test.mjs` 断言"失败后下一次非 force 调用会重新请求"）。

### 自动发现（mise）
- 每次探测必须有总超时（`MISE_ENV_TIMEOUT_MS`；`graceMs` 不是超时）；结果按 `AUTO_DSN_TTL_MS` 缓存；工作区之间并发。
- **预算计时器不 `unref()`** → [原因](doc/ARCHITECTURE.md#自动发现的代价与unref教训)。
- `resolveWorkspaceRef` 必须用与扫描同一个 `listWorkspaces(ctx)`。

### 其他不可退化
- 依赖只进不出：`config ← state ← mcp`；`config ← runtime|toml|capability ← adhoc`；`mcp ← tools ← index`；`adhoc|collect ← tools`（`collect ← mcp` 只为 `assignConnectionAliases`，collect 不反向依赖）；`state|options ← policy ← index`（policy **不** import mcp：`@` 目录的取行函数由 index 传入）；`meta`/`update` 是叶子。禁循环 import。
- schema 弹性：`await import('@deepseek-ai/schemastery')` 失败 → `Config` 保持 `undefined`（Loader 跳过校验，页面与工具照常），不改回静态顶层 import。
- `policy.mjs` 唯一 system prompt 段（order 8900）：已配置连接走 `dbhub_*`、禁 CLI/脚本/驱动/其它 MCP/其它数据库插件绕过、只读被拒不换途径；另有一行钉会话权限（「仅可查看」不写库、「工作区内修改」写操作弹窗确认、被拒后同样不得换途径）。不支持的库让给用户其它插件、判不准先问。另解释 `@db:<句柄>` 标记（按出现顺序一一对应、一条消息可有多个）并附 `别名→句柄` 目录（`POLICY_CATALOG_MAX = 12`，超出附 `dbhub_list_sources` 指针，**只有别名与句柄**，绝无 DSN/主机/账号）。取行函数由 index 传入（`registerDbhubPolicy(ctx, latestSummaries)`），policy 不 import mcp。`announceAccessPolicy=false` 时 `text` 为空。门禁 `test/policy.test.mjs`（含 900 字符预算）。
- 启用/禁用：`state.setEnabled` → `credentials.json`；禁用时工具首行返回「插件已禁用」。
- `lastError` **只由 boot 失败写入**（`state.recordError` / `clearError`），工具调用错误不进卡片：它是"插件起不来"的诊断位，不是运行日志。要接工具错误必须先有"成功即清空"的语义，否则一次偶发失败会永久挂在页头（本次刻意不做）。
- SSH 口令弹窗**只在没给 keyPath 时出现**（`tools.mjs` 的 `auth==='key' && !keyPath` 分支）：给了路径就按"无口令"假设，**零打扰是刻意的**（`test/configure-options.test.mjs` 用 `dialogs === 0` 钉住）。带口令的私钥需用户先在界面里配 passphrase，不要让模型路径去追问。
- 存储：`$DSH_HOME/storages/dsh-dbhub-live/`（credentials / prefs / runtime / dbhub-runtime / tmp / exports）；`writeJsonFile` tmp+rename，失败只 `warnOnce`；load 时清洗 + 一次性回写迁移，**未知字段保留**；进程环境变量不参与连接解析。**SSH 口令与数据库口令的值都不在 credentials.json**：它们在 DSH 凭据库（默认 `$DSH_HOME/.credentials.yaml`，DSH 管理）里，本文件只留 ref（`ssh.*Ref` / `dsnPasswordRef`）；凭据服务缺失时回退明文并警告一次。`exports/` 是默认导出目录，`exportDir` 可把它指到别处（此时该目录不在本树下）。
- **写入保留未知字段**：`normalizeStore` 在 load 时保留 workspace 级与 env 级未知字段，写入侧必须同样保留——`setWorkspaceEnv`/`setWorkspaceEnvOptions`/`renameWorkspaceEnv`/`removeWorkspaceEnv` 都用 `{ ...entry, environments }` 与 `{ ...previous, … }` 重建，否则一次写就把旧版留下的字段擦掉（load 的承诺变成空话）。因此 `applyEnvOptions` 的 `false`/`null` 必须是**显式 delete**：spread 会把字段放回来，靠"不赋值"删不掉。门禁 `test/source-identity.test.mjs`。
- `writeJsonFile` 的临时文件 `mode: 0o600`、`DATA_DIR` / 子目录 `0o700`（Windows 忽略 mode，靠 profile ACL）。**升级来的旧目录/旧文件必须补 chmod**：`mkdirSync(recursive)` 不改已存在目录的 mode，所以 boot 时与每次写入后 best-effort `tightenStorageModes()`（Windows 跳过；失败只 `warnOnce` 一次、文案只带文件名与错误码）。`setFsHooks` 是给测试观察 mode 参数的注入缝，生产恒用 node:fs。旧版明文 `dbhub.toml`（4.0 之前就是连接库）：boot 时 `sweepLegacyConfigFile()` 直接删除并 `warnOnce` 一条不带内容的警告（D1）。

### dsh-Go 手机端原生面板（`lib/native.mjs`，6.1 起）
- **一份声明 + 一个注册**：`package.json` 的 `dshGo.contributes.panels`（id 恒为 `dbhub`）声明「有这个面板」；`index.mjs` 的 `wireNativePanel(ctx, core)` 通过 `registerNativePanel` 把视图/数据/动作交给桥接。**`ctx.inject(['dshGo'], …)` 是唯一正确写法**：写 `['dshGo?']`（cordis 没有可选依赖语法）回调永不执行，把 `dshGo` 放进顶层 `inject` 则让插件在没有桥接的主机上整个起不来。两者都由 `test/native-panel.test.mjs` 用**剥离注释后的源码**钉住（注释里举例了这两种错法，门禁不能命中自己的文档）。
- **零知识靠构造，不靠过滤**：dsh-Go 的视图协议**根本没有密码组件**，所以面板不碰连接与密钥——那留在网页版（本插件注册了 `configure({auto:false})`，App 因此显示「在网页版设置」）。数据模型只带 `alias` / `env` / 工作区标题 / `connLabel`（`scheme://host:port/db`，整个 userinfo 段已被剥掉）/ 只读标记 / 有效设置值；**SSH 隧道只显示「经 SSH 隧道」，不发布 host/user**。`test/native-panel.test.mjs` 断言序列化结果里没有 userinfo、口令关键词与隧道身份，`test/native-panel-wiring.test.mjs` 再走一遍**真实摘链路**（`summarizeRows` → `connLabel` → `panelData`）——手工夹具挡不住摘要层以后多带一个字段。
- **只用视图协议 v1 的组件**（`stack`/`callout`/`text`/`list`/`keyValue`/`options`/`actions`），不写 `v: 2`：v2 组件在老 App 上是灰色占位，而这个面板的价值恰恰是「任何能画面板的 App 都画得出来」。`options` 是 v1 里唯一能表达「点一下改一个值」的组件，所以可改的设置都做成**有界选项**（`OPTION_CONTROLS`：行数上限 / 并发 / 侧边栏 / 访问策略）。
- **可改的只有「不需要探针、不需要密钥」的东西**：四项全局设置有界选项（`OPTION_CONTROLS`：行数上限 / 并发 / 侧边栏 / 访问策略）+ **每个连接一个只读开关**（`roRows`，v1 `list` 行的 `action`，传目标值 `ro:'1'/'0'` 而不是「切换」）。`exportDir` 是自由文本且保存时要探针证明可写，**手机端不提供控件也不提供同名动作**（`OPTION_CONTROLS` 里没有它、`test/native-panel-wiring.test.mjs` 的「the phone cannot reach the one setting whose write needs a probe」钉住没有 `set.exportDir`）；连接/DSN/口令/SSH 隧道永远在网页版。
- **只读开关是第二条写路径入口，但复用同一个写入器**：`deps.setReadOnly` → `applyOptionsOp(...)`（就是卡片 `.dbh-rochip` 发的 `{op:'options', readOnly}`）。**动作必须是 async 并 `await`**：这个写入器是异步的，同步处理器会把 Promise 当结果、把**已经落地**的写报成失败并弹出反向提示。
- **每个连接两行、各一个动作**：v1 的 `list` 行只有一个 `action`，所以探测（`rows`，点按测连通性）与只读开关（`roRows`，点按切换）分成两个列表，不共用一行——两处的后果不同，混在一行里用户没法预期。
- **写路径恒为一条**：面板动作 → `deps.setOption` → `commitOptionPatch`（= `POST /options` 用的同一个 `validatePatch → applyPatch(persist:true) → writeOptionsToForm`）。**不许在 native.mjs 里另写一条 `applyPatch`**：第二条写路径就是第二个能让 `exportDir` 跳过可写探针的地方。动作返回 `{patch:{sel}}` 把宿主真实选择推回去，所以被拒的点击在手机上会**弹回原值**而不是停在一个宿主没接受的值上。
- **动作都无副作用或可逆**：`toggle`（启用/停用，`state.setEnabled` + `core.publish()`）、`refresh`（`core.publish()` 重走工作区，返回 `{refresh:true}` 让 App 重读视图）、`set.<key>`（上面那条写路径）、`test`（**延后效果**：`SELECT 1` 走一次性 dbhub，`pending` + `result`；失败的细节只进宿主日志，toast 只给结论，因为 toast 上限 40 字且不得回显主机名）。托盘里没有 `open`/`link`/`command`——延后结果本来也只允许 `insert`/`copy`/`toast`/`patch`。
- **行不可寻址就不给 `action`**：`path` 为空的行没有工作区可定位，带上 `test` 会让每次点按都必然失败；行数上限 `MAX_ROWS = 20`（App 的 `list` 是 50 行、面板 32 KiB），超出压一条「还有 N 个连接」的**不可点**行，空列表压一条说明行——视图 v1 没有条件渲染，这两条靠数据表达。
- **存储值不在选项集里时一盏都不亮**：`selectionOf` 只把真正等于某个选项的值写进 `sel`（运维在 `cordis.yml` 钉了 `250` 行 → 行数控件不亮任何一项），不去「就近取整」——那会把状态报成另一个值。
- **推送而不是轮询**：`panelFeed` 先同步 emit 一次，再订阅 `state` + `options` + `core.onMirror`。`publishMirror` 从空函数变成「通知面板」的挂点（HTTP 桥接仍是拉取式，**行为不变**），所以一次发现走查落地、一次卡片写入都会推给面板；桥接按 `deepEqual` 丢掉没变的模型，通知过频是免费的。**首次打开且缓存为空、且插件是启用状态**才触发一次走查（停用时不走查：走查会为每个工作区 spawn `mise env`）。取消函数释放全部订阅，**不留计时器**。
- **启用状态与选项是同一份**：面板读 `state.snapshot()` + `options.snapshot()`（**扁平合并**，键集不重叠），手机端看到的与网页版同一有效值；改值走上面那条唯一写路径。
- **Config 描述为手机表单而写**：dsh-Go 的原生表单把**短描述当标题、长描述开头的「名称（…）」拆成标题+说明**（`_titleRunes = 18`，`leadingPhrase` 要求 2–18 个汉字）。所以每个 `description` 都写成 `{zh, en}` 且以名称开头——否则手机上显示的是 `defaultMaxRows` 这样的驼峰键。门禁 `test/native-panel.test.mjs` + dsh-Go 侧的 `node sdk/plugin-kit/bin/check.mjs <包目录> --load`（视图按 zh-CN/en-US × plugin/features 四种组合渲染）。

### 客户端半（细节见 [doc/CLIENT.md](doc/CLIENT.md)）
- 手写 lazy-CJS bundle，无构建；`id` = Loader entry 名；三入口都要在：`settings.section`（始终）/ 侧边栏（`enabled && showSidebarEntry`）/ `plugins.row.config`（始终）。
- **写失败必须可见**：face 的写 promise 在失败时 reject（失败分支不得写 `noop`），组件渲染 `.dbh-error .dbh-writefail[role=alert]` 且**不置 `saved`**；`/state` 失败时读 `snapshot.status === 'error'` 渲染 `.dbh-loadfail` + 「重试」（`face.refresh()`）；**错误行还要带自救指引**（去「设置 → 插件」确认启用、升级后重启）——宿主半没加载时这张卡片是唯一还能说话的地方；写被拒后补一次 `refresh()`（写占用的读序号会丢掉先发的 `/state` 读，失败时卡片可能停在 loading 到下一次轮询）；`sidebarWanted()` 只在 `enabled === true` 时注册（未知/失败不注册）；`summary` 与 `page` 两种 view 的 Hook 序列必须一致（summary 早退只能放在所有 Hook 之后）。门禁 `check:ui` 的 `[31]`–`[49]` 用失败桩（401 / `{ok:false}` / fetch 拒绝 / 晚到的读 / 非 JSON / 缺 value / 失败的更新检查 / 批量测试的挂起探针）钉住，假 react 按组件身份校验 Hook 数。
- **连接列表的搜索 / 排序 / 批量测试是纯视图状态**：`filterRows` / `sortRows` / `batchSummaryOf` 是**纯函数块**（源码里 `PURE`/`END … pure helpers` 两个标记之间，`test/conn-list.test.mjs` 按块提取做单测，所以**块内不得引用 React/DOM/计时器/其它模块状态**）。搜索只匹配 `title`/`env`/`alias`/`conn`（**没有任何 DSN 路径**），过滤**只影响显示**（`groups`/`workspaces` 未过滤，供页头计数、`datalist`、`envCollision` 与 `@` 候选使用）；`layoutModeOf` 也用未过滤的 `groups`（否则筛到一条会在平铺/折叠间跳）。`最近更新` 的戳来自**工作区快照** `items[].updatedAt`（行自身有则优先），没有快照的挂载退化为名称顺序——不发明时间戳。批量测试**读 `POST /op` 响应里的 `body.value.testResult`**（宿主应答前已写入），按 nonce 关联，**不新增协议、不新增轮询**；批量状态（`batchRef`+`batch`）与单行状态（`tests`/`nonceKeys`+mirror effect）**分离**，只共用一个按唯一 nonce 键的 `testTimers`（看门狗句柄，卸载时统一清）。并发读设置 `batchConcurrency`（1–8，默认 2；`batchConcurrencyOf` 每次渲染算一次），N = **过滤后的可见行数**；停止只清队列（未开始的回「未测」，在途请求照常完成，**不伪造取消**）；对已完成的批量行点 ▶ 先 `forgetBatchRow` 丢掉该行结论（否则单击结果被批量行盖住＝"点了没反应"）。门禁 `check:ui` `[49]`。
- **`@` 输入源**：`ctx.inject(['inputTriggers'], …)`（可选服务，**不进导出的 `inject`**，否则缺失时整个浏览器半区永久 pending）；注册名 `dbhub`/`trigger:'@'` 是稳定 ASCII（它同时是 reference 路由键，不做本地化）。**两级菜单**：顶层一个分组「dbhub 数据库」= 当前工作区的行 + 一行 `drill:true` 的「其他工作区」文件夹；下钻后 = 其他工作区的 `工作区 · 环境`。**层级状态存在草稿文本里**（`onPick` 的 drill 返回 `{text:'@其他工作区', continue:true}`），不依赖控制器全局的 `drilled`——那玩意在**别人**（DSH 文件树）下钻时也是 `true`，只看它会让我们在别人的目录里继续显示（真实 BUG，已修）。判据 `ownDrillRest(query)`：草稿在 `@` 之后不以本地化标记开头且非空 → **返回 `[]`**；`drilled && query === ''` 例外返回顶层（面包屑回顶层写的是裸 `@`）。`header()` 用同一判据给面包屑（`value:'root'` 回顶层）。每行只带**别名 / 句柄 / `conn` / 工作区标题 / 只读标记**，描述是 `host:port/db`（**无 scheme**），绝无 DSN/账号；`onPick` 的 `insert.source` 必须等于注册名、`ref` 用不可变句柄；`codec.serialize → '@<别名>'`（别名缺失回退 `@db:<句柄>`；**多选靠它逐 chip 序列化**）、`codec.clipboardText` 用当前别名；`lexicon`/`subscribeLexicon` 跟随 face 已有通知（**不新增定时器**），`warm` 只触发一次既有 `refresh`；**首次 `@` 早于第一次 `/state` 落地时，`candidates()` 先等一次有界的 `refresh`**（并发共享同一个 promise），否则空分组会让菜单立刻关闭、用户第一次按 `@` 像是坏的；当前工作区没有数据源 → 不出空分区（只留文件夹行），没有其他工作区 → 不出文件夹行，无 `sessions` 服务 → 平铺退化；停用/读失败/无行 → 空候选（空组自动关菜单），绝不抛错或显示假数据。门禁 `check:ui` `[47]`（40 条，含「别人下钻必空」回归门）。
- **写/读两条水位线，`form.set` 只认 `true`，缺 value 不是空页**：读按 `appliedSeq` 丢旧（写发起时占一个更高的读序号），写响应另走 `appliedWriteStamp`（**不**与读序号比，否则「写先发 → 读后发 → 读先回 → 写后回」把写自己的答案丢了）；`form.set` 只有 `ok === true` 算受理（`undefined` 曾导致零 POST 还印「已保存」），其余回落 `POST /options`；`value` 不是非空对象时读进 `status:'error'`（保留旧行）、写 reject，绝不 `publish({status:'ready', value:{}})`；`res.json()` 失败统一本地化；每次写最多等 `WRITE_TIMEOUT_MS = 90s`（> SSH 看门狗，超时只按失败渲染）。门禁 `[38]`–`[41]`。
- `apply()` 可重入：locale 注册失败降级 `localTranslator`。
- **实测列宽靠回调 ref**（`attachMeasuredWidth`）：observer 由 callback ref 挂/换/卸，卸载 effect 只 disconnect，**没有计时器**。不要在空依赖 effect 里读一次 `ref.current`——列没在那一刻挂上就永不重测，宽度恒 0、布局静默退回 viewport。门禁 `[45]`。
- 升级链接的 tooltip = `ver.linkHint`（「展开升级说明与安装命令」）；`ver.copySpec`（「点击复制 …」）**只属于面板内的复制按钮**。门禁 `[24]`。
- 两个 locale 字典**不得有重复键**（对象字面量静默保留后者，改前一条永远无效）；`test/client-format.test.mjs` 按源码断言去重 + 中英键集相同 + en 表不含中文。
- 样式只允许 `--dsw-alias-*` token + 中性半透明兜底；组件不接触 ctx。
- 行内只显示 `w.conn`；操作只用图标；`source` 可复制 chip；库名不截断 → [原因](doc/ARCHITECTURE.md#布局取舍)。
- 空闲不轮询（残留 interval 会让 `check:ui` 挂住不退出）。

## 质量门

```bash
npm run check            # 语法：全部 lib + client.js
npm run check:secrets    # 脱敏门禁（槽位 + 兜底 + 本地 denylist）
npm run check:ui         # 客户端离屏渲染 + 点击交互
npm run check:docs       # 文档链接/锚点、影响矩阵路径、包内文档一致性
npm run test:unit        # 全部 test/*.test.mjs（每文件一个 node 进程，跨平台）
npm run support:check    # 支持矩阵结构：生成物 vs matrix.json + 已提交证据摘要
npm run support:evidence # 证据摘要是否落后于本机 .release-test/reports（没有报告就跳过）

# 单测也可逐文件跑（沙箱内 node --test 的 runner 子进程 EPERM）
Get-ChildItem test/*.test.mjs | ForEach-Object { node $_.FullName }
```

- **`test/gates.test.mjs` 是「门禁的门禁」**：每个门禁都拿 `%TEMP%` 仓库副本喂坏样本，断言「好样本 exit 0 / 坏样本 exit 1」。**改任何门禁脚本，先让自测红一次再改**——不能失败的检查只是装饰。
- **`check:docs` 的覆盖面**：`AGENTS.md` + `README.md` + `README.en.md` + `doc/*.md`。两份 README 里若出现**相对** `doc/` 链接，目标必须在 `package.json` 的 `files` 里；`AGENTS.md` 只在仓库里读，不做随包要求。npm 包**只含运行时**（`lib` / `cordis.patch.yml` / 两份 README / `LICENSE`，实测 24 文件 / 约 287 kB），README 的文档链接用 GitHub 绝对地址、截图用 raw 地址。
- **`check:secrets` 的三个硬点**：① 带引号的赋值**不享受**裸标识符豁免（裸标识符豁免只给 `password: req.body.password` 这类代码引用；`password: '<裸单词>'` 就是写下来的口令，必须红）；② **无引号值的豁免只在代码文件里存在**，且只认「全大写下划线常量」「含点号成员路径」「不含数字的纯单词」三种形状——`.md` / `.yml` / `.yaml` / `.toml` / `.env*` 不给豁免（`password: hunter2` 就是最真实的泄漏形状）；判据与逐文件类型夹具见 [doc/DESENSITIZE.md](doc/DESENSITIZE.md#password-规则的判据d1-d2)；③ 本地 `.env` denylist 的正则编译失败 = 门禁失败（`exit 1`），不是提示——那一层是唯一能看见裸项目名/库名的规则，坏了不能报 clean。
- **`release:preflight` 的证据是自洽性检查，不是执行证明（D8）**：它校验「报告 + 判定 + 矩阵 + 工作树」彼此一致（版本、tree、矩阵哈希、声明目标、`pass>=1 && skip===0`），手写一份自洽的 `report.json` + `verdict.json` 同样能 `exit 0`。真正证明跑过的只有 `npm run test:release` 的日志与 `.release-test/reports/` 里的原始证据，所以**不要把它当作"测试确实跑过"的凭据**，也不要把"preflight 绿了"当成可以跳过一次实跑的许可。同理，diff 结果每次用独立临时文件并在启动时清掉旧 `preflight-git.log`：历史行不得参与本次判定（只改了生成文档时也必须绿）。
- **`support:check` 只比结构**：`doc/SUPPORT-MATRIX.md`、`release-test/mise.toml`、两个 README 的版本段，输入是 `release-test/matrix.json` + **已提交的** `release-test/evidence-summary.json`；比较前归一化行尾（生成器写 LF，Windows 检出可能是 CRLF，`git diff` 却为空）。**证据必须随包**：`.release-test/reports/` 被 gitignore，渲染若依赖它，干净 checkout 重算得到「未验证」与提交版不等——旧版每周 CI 必死在第一步。`support:evidence` 才是「本机报告 vs 摘要」的新鲜度校验，没有 `.release-test/reports/` 时自跳过。
- **预览版可以早于矩阵发布（仅限 `x.y.z-rc.*`）**：`release:preflight` 把**证据类**问题（版本/提交/时效/矩阵哈希/声明版本未跑）降级为警告，因为测试版的意义就是拿真包去跑矩阵；发版后必须立刻用 npm 包装上并跑全量矩阵（见 [doc/RELEASE.md](doc/RELEASE.md)）。`x.y.z` 正式版这些仍是硬阻断；与证据无关的安全项（脏树、报告 red、AI 判定 fail、目标全 skip）对预览版同样硬。门禁 `test/gates.test.mjs` 两种形态都钉住。
- **`release:preflight` 不认「空报告」**：声明版本必须 `checksCounts.pass >= 1 && skip === 0`。`aggregate()` 把全 skip 折成 `warn`，只看 `fail|error` 会让「一项都没跑」通过发版闸门。
- **`prepublishOnly`** = `check` + `check:ui` + `test:unit` + `check:docs` + `check:secrets` + `release:preflight`（发布前自动跑全套，不只是文档/脱敏/闸门三样）。
- CI：`.github/workflows/quality.yml` job **`gate`**（ubuntu-latest + Node 24），push `main`/`dev`、所有 PR、`workflow_dispatch`；`main` 分支保护把它设为必需检查。另有 `release-matrix.yml` 每周一 03:17 UTC 定时在 `dev` 上**只测最新发布的 DSH 版本**（真实 `dsh plugin add` + 预装固定版 dbhub）；缓存标记按「检出提交 SHA + 最新 DSH 版本」记录，二者都没变化就跳过；新版本未进矩阵时只在 CI 工作区临时补一个 target，不改仓库矩阵。也可用 `workflow_dispatch` 手跑当前分支的最新版本；它仍是 advisory，不加入分支保护。
- **版本漂移监控**：`version-watch.yml` 每周一 03:20 UTC（+ `workflow_dispatch`）比对**本插件自己**的 `package.json` 版本与 npm `dist-tags`（**不监控 DSH 版本**）；`ahead`/`behind`/`diverged` 开 issue `chore: 版本待发布（<status>）`（同标题 open 的只追评论），除 issue 外不产生任何副作用、**永不 `npm publish`**；网络失败以退出码 2 让 job 红并且**不得判成 `ok`**。见 [doc/RELEASE.md](doc/RELEASE.md#版本漂移监控)。
- **CI 是真实执行**，Linux 会暴露 Windows 掩盖的缺陷 → [原因](doc/ARCHITECTURE.md#自动发现的代价与unref教训)。
- 发布前在隔离实例完整冷启动一遍：见 [doc/DEVELOPMENT.md](doc/DEVELOPMENT.md) 第 3 步（含 200/401 与 bundle 校验）。

## 变更影响矩阵

改动前先去 [doc/IMPACT-MATRIX.md](doc/IMPACT-MATRIX.md) **按类型核查一遍联动项**（该表按需加载，本文件不内联）。矩阵本身也是受管文档：出现新的联动关系要同次加行，`npm run check:docs` 会校验它的路径与链接。

## 约定

- 产品文案中文、代码注释英文；零知识不可绕过；扫描必须经 `askUser` 授权。
- 仓库内一切内容视为公开分发：不得出现真实主机/账号/密码/库名/项目名，也**不得出现本机绝对路径**；示例主机用回环或 RFC 5737、示例密码用 `CHANGE_ME`；新出口同次登记槽位表；发现新真实值只写本地 `.env`（详见 [doc/DESENSITIZE.md](doc/DESENSITIZE.md)）。
- `state.*` 之外不要直接改持久化。
- 发布：默认只往 `dev` 提交/推送；动 `main`、打 tag、发 npm 前先向用户确认（「可以了，发布」= dev 测试版）。**产物一律 `npm pack`**（不用 `pnpm pack`：它会剥掉 `scripts.prepublishOnly`，导致本地产物与 registry 产物不是同一份字节）。**顺序恒为「先 npm，后 GitHub」**：npm 发布成功后，把 registry 里那份取回来（`npm pack dsh-dbhub-live@<ver> --pack-destination .qa`）核对哈希，用它作 Release 附件。测试版 = 版本号带 `-dev.N`/`-rc.N` + `npm publish --tag dev` + `gh release --prerelease`。流程见 [doc/RELEASE.md](doc/RELEASE.md)。
- 增加行为时同次更新本文件 + `doc/REQUIREMENTS.md` + README（双语，`README.md` 为唯一真源，`README.en.md` 由 AI 同次派生）。
