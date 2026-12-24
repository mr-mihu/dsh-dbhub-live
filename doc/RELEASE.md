# 发布与版本（按需加载）

> AGENTS.md 的配套文档：打 tag、发 dev/正式版、改版本号、跑版本矩阵时读。
> 质量门命令与脱敏红线见 [AGENTS.md](../AGENTS.md)；脱敏细则见 [DESENSITIZE.md](DESENSITIZE.md)。

## 发布测试门（`release-test/`，每个声明版本都实测 web 端）

**支持哪些 DSH 版本不靠记忆**：`release-test/matrix.json` 是唯一声明，`doc/SUPPORT-MATRIX.md` 是由证据生成的表，`npm run release:preflight` 是发版闸门。

```powershell
mise -C release-test install  # 一次性预装矩阵里的全部 DSH 版本（不激活；没 mise 可跳过，测试会自动回退 npm）
npm run test:release          # declared 矩阵：钉版 CLI + 隔离 DSH_HOME + 真实 dsh web + HTTP/日志探针
npm run test:release:all      # 连 advisory 观察项一起跑
node release-test/run.mjs --only 0.3.0-rc.2   # 只跑一个版本（调试用，不能当发版依据）
npm run support:matrix        # 重新生成 doc/SUPPORT-MATRIX.md（矩阵或证据变了就重生成；会先刷新证据摘要）
npm run support:check         # 校验结构：生成物 vs 已提交的 matrix.json + evidence-summary.json（CI 用）
npm run support:evidence      # 校验证据摘要是否落后于本机 .release-test/reports（没有报告就跳过）
npm run release:preflight     # 闸门：报告新鲜 + tree 一致 + 矩阵未变 + 声明无偏差 + AI 判定通过 + 工作区干净
```

- 产物：`.release-test/reports/<run>/` —— `report.md`（人看）、`report.json`（机器）、`judge-prompt.md`（给 AI）、`evidence/<版本>/`（安装/启动日志与探针回执）。**`.release-test/` 不进 git**（`.gitignore` 已排除，脱敏门禁 `SKIP_DIRS` 已跳过）。
- **证据摘要随包，报告目录不随包**：`support:matrix` 把本机报告蒸馏成 `release-test/evidence-summary.json`（提交、无路径无秘密），`doc/SUPPORT-MATRIX.md` / 两个 README 只从它渲染。所以干净 checkout（CI）重算得到同一份文档，`support:check` 不会再因为「本机没有报告」变红。**矩阵或证据变了必须重跑 `npm run support:matrix` 并把摘要一起提交**。
- `support:check` 只比**结构**，且比较前归一化行尾（生成器写 LF，Windows 检出可能是 CRLF）。`support:evidence` 才是「本机报告 vs 摘要」的新鲜度校验，CI 里自动跳过。
- **AI 判定是流程的一步，不是可选项**：按 `judge-prompt.md` 复核证据 → `node release-test/run.mjs verdict --template --run <dir>` 生成骨架 → 逐版本写结论、逐条回答 open question → `npm run release:verdict`（即 `verdict --check`）校验（硬失败不能判成 pass，报告哈希必须对得上）。
- 结果解读：`fail` = 硬失败，禁止发版；`warn`/`skip` = 进 open questions 由 AI 判定（例如沙箱里被迫手工装配）；`claim drift` = 声明与 manifest 矛盾（典型：peerDependencies 范围排除预发布版）——**报告照跑，但闸门会拦住发版**。
- 增删支持版本：只改 `release-test/matrix.json`，再 `npm run support:matrix` 重生成文档；`package.json` 的 `dsh.compatibility.dshReleases` 必须与矩阵一致（`node release-test/run.mjs matrix` 会列出偏差）。
- 隔离纪律：每个版本都在 `.release-test/homes/dsh-<版本>/` 里跑，**永不碰用户真实 profile**（主实例 fail-loud）。CLI 一律钉版。
- **CLI 来源**：默认 `--cli-source auto`——mise 里预装了该版本就用 `mise x npm:@deepseek-ai/dsh@<版本> -- dsh …`（不激活），否则回退 `.release-test/cache/tools/` 的 npm 一次性安装；报告里记录每个 target 实际用了哪种。预装清单 `release-test/mise.toml` 由矩阵生成，勿手改。确认 mise 装齐后可 `node release-test/run.mjs clean --tools` 回收 npm 缓存（每版本约 470 MB）。

## 跨版本升级实测（`--tier upgrade`，每次正式版前必跑）

上面的 `declared` 矩阵测的是**全新安装**（干净 home）：它能证明「新包装上去能跑」，证明不了「用过旧版、有数据的机器升上来会不会坏」。商店里真实用户的机器都是后者，所以另有一个档位**模拟升级**：

```powershell
# 全部声明版本，基线默认 6.2.0（上一正式版；缺了就从 npm 拉一次并缓存）
node release-test/run.mjs --tier upgrade

# 上一版 → 这一版（上一版还没发也行：用 --baseline-tarball <file>）
node release-test/run.mjs --tier upgrade --only 0.2.2-rc.2 `
  --tarball .qa/dsh-dbhub-live-6.0.0-rc.6.tgz --baseline 6.0.0-rc.5
```

> 没有对应的 npm script，这是故意的：升级档只在发版前手动跑，不该出现在 `prepublishOnly` 的默认链路里（每个目标两次启动，很慢）。

每个目标跑两段：

1. **装旧版**（`--baseline <version>`，默认 `6.2.0`；也可 `--baseline-tarball <file>`）到隔离 home，boot 一次，**用旧版自己的 HTTP 接口造真实旧数据**：两条连接（一条只读、一条 SSH 隧道，DSN 里都带口令）+ 改 `showSidebarEntry` 偏好。（`updateIntervalDays` 是旧版字段，6.2 起已从当前插件移除，不再作为升级必须保留的偏好。）
2. **就地升级**到被测产物（同一条 `dsh plugin add` 路径，同一 home），再 boot 一次，然后跑**既有全套探针**（界面/通道是否还正常）+ 升级专属断言。

升级专属断言（都在 `report.json` 的 `targets[].upgrade` 里）：

| 检查 | 断言 | 失败意味着 |
| --- | --- | --- |
| `upgrade.baseline-install` / `upgrade.baseline-seed` | 旧版真的装上了、真的写下了两条连接和一项偏好 | 前半段没成立，后面的结论一律不算 |
| `upgrade.connections` | 两条连接都还在，`ro` / 隧道描述、`conn` 元数据、工作区路径逐项不变 | 升级把连接丢了或改坏了 |
| `upgrade.prefs` | 种子写的偏好不变（`showSidebarEntry`；`announceAccessPolicy` 也必须保持默认 true） | 设置被重置 |
| `upgrade.bundle-version` | `node_modules/<包>/package.json` 的版本 == 新产物 | **"升级了但界面还是上一版"**（pnpm 没换包） |
| `upgrade.store-migrated` | **有界等待**「连接文件里已无内联口令、且该行有引用」（最多 15s，每 500ms 读一次 store），等到才判 pass | 口令没迁移，或引用悬空（口令丢失） |
| `upgrade.secret-resolve` | 在同一个等待窗口结束后再探（否则会读到迁移中间态）：报的是**连不上库**（正常，种子指向关闭端口），不是「口令已不在凭据库」 | 迁移后连接不可用 |
| `upgrade.boot-log` | 升级后的 boot 日志里没有 uncaught / unhandled rejection / fatal | 升级后宿主半崩过 |

- **结果怎么读**：`upgrade.store-migrated` 有两条**主机能力分支**。① 这台 DSH 的 `credentials` 服务对插件根本不可用（boot 后写入也拿不到引用）→ 明文是**文档化的降级**，判 `warn`（迁移没被测到，不代表它坏了）。② 服务可用但 15 秒窗口内迁移一直没发生 → 判 `fail`，detail 里带**最后一次读到的 store 形状 + boot 日志尾部**（含插件的迁移重试诊断）。**迁移是 boot 之后的异步动作**（宿主延迟挂载 `credentials`，插件按 500ms 起指数退避重试），所以这条检查必须等窗口，不能一次读定生死——一次读只会把一个正常的一两秒窗口判成 bug。
- **`/state` 的 `passwordUnsplit` 不算硬失败**：它是「上一次发现遍历」缓存的旗标，可能比 store 晚；store 迁移已完成而视图还挂着旧标记时，`upgrade.view-marker` 记一条 `info`（卡片 tooltip 仍是旧提示，纯显示问题），不改变判定。
- **为什么不用 `skip`**：`verdict --check` 把「升级段缺失 / 升级步骤被跳过 / `upgrade.*` 被判 skip」一律视为**未通过**——这一档的意义就是必须真跑，跳过等于没测。
- **什么时候跑**：**每次正式版前必跑**（与 `declared` 矩阵一起构成发版依据）；预发布可以只在与上一版的差异涉及存储/凭据/设置/客户端包时跑。它比较慢（每个目标两次启动），所以不进 `prepublishOnly`。
- **它还测不到什么**：跨多个大版本（如 `5.1.0` → `6.0.0`）的跳版、多个工作区之间的数据、导入他人 profile、以及**旧版客户端缓存**（浏览器里上一次的 bundle）——这几类需要额外造场景，见 `release-test/README.md` 的待补清单。

## 分支职责

- `dev`：**集成/测试分支**。所有改动先落这里（直接提交，或功能分支 PR 进 dev）；允许 force push；CI（`gate`）在这里跑。
- `main`：**只用于发布**。已开分支保护：必需检查 `gate`、禁止 force push、禁止删除。改动只能从 `dev` 经 PR 合入，main 上不再有其它直接提交。
- 每次发布后 `dev` 与 `main` 收敛：`git checkout dev && git merge --ff-only main`。

## 触发词与硬约束（最重要，别越界）

- 用户说「**可以了，发布**」（或类似）= **发 dev 测试版**。此时**绝不**动 `main`、**绝不**执行默认（`latest`）的 `npm publish`。
- 只有用户明确说「**合并主分支发布正式版**」（或等价明确指令）时才走正式版流程；并且**正式版的 npm 发布命令只输出给用户手动执行**——代理不代发（用户自己登录拿凭据）。仓库里没有 `NPM_TOKEN` secret，CI 也不会替你发。
- **已发布的 tag 与 npm 版本绝不移动 / 删除 / unpublish**；发现缺陷就发下一个补丁版本（发布出去的东西收不回来）。
- 测试版**必须** `--tag dev`（若发 npm）+ GitHub `--prerelease`；只有正式版才能用 `--latest` 与默认 dist-tag，否则 `latest` 会被指到测试版，普通用户直接中招。
- 只有 CI（`gate`）绿的提交才能进 `main`；`npm pack` 的产物名必须与 `package.json` 版本一致。

## 产物用 `npm pack`，不用 `pnpm pack`

**GitHub 附件必须与 npm registry 上的产物是同一份字节**，所以打包统一用 `npm pack`：npm 发布时产出的就是 `npm pack` 的结果，用它打包两边天然一致。

`pnpm pack` 的差异是实测出来的，不是传闻（同一个 `package.json`，只改打包命令）：

| 打包方式 | 文件数 | `scripts` 条数 | `scripts.prepublishOnly` |
| --- | --- | --- | --- |
| `pnpm pack` | 24 | 13 | **被剥掉** |
| `npm pack` | 24 | 14 | 保留 |
| npm registry 上的包 | 24 | 14 | 保留 |

`pnpm pack` 认为发布生命周期脚本不该进入被安装的产物，这是它的设计选择；但结果是**仓库里打出来的 tgz 与用户从 npm 装到的 tgz 不是同一份字节**（sha1 不同），"我测的就是你装的"这句话就不成立了。功能上没有区别（`prepublishOnly` 只在有人对包执行 `npm publish` 时触发，安装时 npm 只跑 `preinstall`/`install`/`postinstall`），但一致性必须靠构造保证，不能靠解释。

`npm pack` 对同样的内容**可复现**：同一棵树连打两次，sha256 逐字节相同（实测）。所以"本地产物 == registry 产物"可以用哈希核对，而不是只凭信任。

**不要**再在任何流程里用 `pnpm pack` 出发布产物；`.pnpm-store` 只服务于本地 `dsh plugin add` 的安装测试。`doc/` 里提到 `pnpm pack` 的历史文档（`PLAN-*.md`、`implementation-notes.md`）是当时的记录，不作为流程依据。

## 阶段一：测试版（在 dev 上）

**测试版 = 预发布产物 = npm 的 `dev` 标签包**。三样必须一致：版本号带 `-dev.<N>` 或 `-rc.<N>`、`npm publish --tag dev`、GitHub Release `--prerelease`。

**顺序是「先 npm，再 GitHub」**：npm 成功了才去发 Release，附件用**从 registry 取回的那份**。这样 GitHub 上的 tgz 就是用户装到的那一份，不需要"应该一致"的假设。

```powershell
git checkout dev && git pull
# 改代码；package.json 版本 = <目标正式版>-dev.<N>（N 不复用，如 5.4.0-dev.1）
npm run check; npm run check:secrets; npm run check:ui     # 再按文件逐个跑单测
npm pack                                                   # dsh-dbhub-live-<ver>.tgz（不要用 pnpm pack）
git add -A; git commit -m "..."; git push origin dev        # CI 在 dev 上跑 gate
# ⚠ 发版闸门（必跑）：在干净提交上跑矩阵 + AI 判定，preflight 不过不许打 tag
npm run test:release; npm run release:preflight
# ① 先发 npm（用户手动执行，2FA；代理不代发）
#    npm publish dsh-dbhub-live-<ver>.tgz --registry=https://registry.npmjs.org/ --tag dev
# ② npm 成功后，把「registry 里那一份」取回来，核对与本地产物逐字节一致
#    （--pack-destination 要求目录已存在，npm 不会替你建）
New-Item -ItemType Directory .qa -Force | Out-Null
npm pack dsh-dbhub-live@<ver> --pack-destination .qa
#    核对：两份 sha256 必须相同（npm pack 可复现，不同就说明附件不是 registry 那份）
Get-FileHash dsh-dbhub-live-<ver>.tgz, .qa/dsh-dbhub-live-<ver>.tgz -Algorithm SHA256
git tag -a v<ver> -m "..."; git push origin v<ver>
gh release create v<ver> --prerelease --title "v<ver>" --notes-file <notes> .qa/dsh-dbhub-live-<ver>.tgz
```

安装验证用 registry 上的包：`dsh plugin add dsh-dbhub-live@dev`（或直接给 `.qa` 里的 tarball）。预发布不会抢 Release 页的 "Latest" 徽章，普通用户 `dsh plugin add dsh-dbhub-live` 仍拿正式版。

`.qa/` 是不进 git 的临时目录（`.gitignore` 已排除），只在发布当次使用。

## 阶段二：正式版（仅在用户明确要求时）

```powershell
# 1) 在 dev 上把版本号转正（去掉 -dev.N / -rc.N），提交 "vX.Y.Z (release): ..."，push dev
# 2) 开 PR 合入 main，等 CI 绿后合并
gh pr create --base main --head dev --title "vX.Y.Z (release): ..." --body "..."
gh pr merge --merge
# 3) main 的合并提交也要过闸门（tree 相同则复用 dev 的报告，否则重跑），然后打 tag
npm run release:preflight
git checkout main && git pull; git tag -a vX.Y.Z -m "..."; git push origin vX.Y.Z
# 4) 打包（npm pack），把 npm 发布命令交给用户手动执行——代理不代发
npm pack
#    npm publish dsh-dbhub-live-X.Y.Z.tgz --registry=https://registry.npmjs.org/   # 不带 --tag → latest 指向它
# 5) npm 成功后，取回 registry 里那一份，核对哈希，再用它发 GitHub 正式版
#    （--pack-destination 要求目录已存在）
New-Item -ItemType Directory .qa -Force | Out-Null
npm pack dsh-dbhub-live@X.Y.Z --pack-destination .qa
#    核对两份 sha256 相同后再发 Release：
Get-FileHash dsh-dbhub-live-X.Y.Z.tgz, .qa/dsh-dbhub-live-X.Y.Z.tgz -Algorithm SHA256
#    tgz 必须作为资产附上，否则下载页只有一个裸 tag。
#    正文格式：新增 / 修改 / 修复 / 优化 各一行一条，不写长段落；中英双语——英文段放在中文段后面。
gh release create vX.Y.Z --latest --title "vX.Y.Z" --notes-file <notes> .qa/dsh-dbhub-live-X.Y.Z.tgz
```

**顺序的理由**：npm 一旦发布不可撤回（tag 与版本号都不能移动/删除/unpublish）。先发 npm 可以用 GitHub Release 当"公告口"——npm 成功后才发公告，且公告里挂的就是用户真正装到的那份包；反过来先发 Release 再发现 npm 发不出去，就会出现"Release 说有、npm 上没有"的落差。

**给代理的默认行为**：本仓库里代理只往 `dev` 提交/推送；`main` 只通过 PR 合入。需要动 `main` 或发 npm 时先停下来向用户确认。

## 预发布版先发、后跑矩阵（`-dev` / `-rc` 专用）

测试版（`6.0.0-rc.1` 这类）**允许在矩阵跑之前发布**，发到 `dev` tag，绝不覆盖 `latest`：

1. 本地四门禁 + `test:unit` + 在**最新预发布 harness**（当前 `0.3.0-rc.2`）上跑一次真实浏览器回归；
2. `npm pack` 产物交给用户 `npm publish … --tag dev`（在目录里发时 `prepublishOnly` 会跑，证据类问题在预览版上只作警告）；成功后取回 registry 那一份，用 `gh release create --prerelease` 附上——**顺序仍是先 npm 后 GitHub**；
3. **发完立刻**用 **registry 上的包**装到各声明版本上跑 `npm run test:release`，产出证据；
4. 证据齐了再考虑 `x.y.z` 正式版（此时 `release:preflight` 对证据是硬阻断）。

未跑矩阵就发正式版仍会被拦住，这条不能绕过。

## 版本漂移监控

`.github/workflows/version-watch.yml` 每周一 03:20 UTC（也支持 `workflow_dispatch`）跑一次 `node scripts/version-watch.mjs`，比较**本插件自己**的 `package.json` 版本与 **npm registry 的 `dist-tags`**，把两类事故变成一条可见的 issue：

- 「代码写完了但没人记得发版」→ 仓库版本高于所有已发布的 tag；
- 「发了版但仓库没同步」→ 仓库版本低于已发布的 tag。

**只查本插件，不查 DSH 版本**：harness 的发布节奏不是本仓库的信息，混进来只会让红灯无法归因。

判定（脚本里的纯函数 `classify()`，单测 `test/version-watch.test.mjs`）：

| 状态 | 含义 | 退出码 |
| --- | --- | --- |
| `ok` | 仓库版本等于某个 dist-tag，或是**已发布基线上的预发布迭代**（`<已发布>-dev.N` / `-rc.N`，即上面「版本号策略」说的正常开发状态） | 0 |
| `ahead` | 仓库版本高于**所有**已发布 tag = 版本号抬了但没发版 | 1 |
| `behind` | 仓库版本低于参照 tag（有 `dev` 用 `dev`，否则用 `latest`）= 发布过的东西仓库里没有 | 1 |
| `diverged` | 仓库版本夹在两个 tag 之间（不高于全部、也不低于参照 tag）= registry 与仓库对不上 | 1 |
| `error` | registry 连不上 / 没有可用 dist-tags / 版本号不是 semver | 2 |

- **网络失败不得当成 `ok`**：退出码 2 让 job 直接红（`::error::`）且**不建 issue**——连不上 registry 时谈版本漂移没有意义。
- 非 `ok` 时开 issue，标题固定为 `chore: 版本待发布（<status>）`，正文含仓库版本、`dev`/`latest`、最近 5 条提交与下一步建议；**幂等**：同标题且 open 的 issue 已存在就只追一条带日期的评论，不重复开、也不自动关（处理完手动关）。
- **标题与正文由脚本的纯函数生成**（`issueTitle` / `issueBody` / `issueComment`，单测 `test/version-watch.test.mjs` 断言措辞与「`ok` 绝不生成 issue」）：`--issue-dir` 把它们写成 `title.txt` / `body.md` / `comment.md`，workflow 只负责「搜标题 → 创建或评论」。这样措辞在本地就能验证，不必发一条真 issue 去试。
- **为什么不会自动发布**：发布有硬约束（见上文「触发词与硬约束」）——测试版必须 `--tag dev` + `--prerelease`，正式版命令只输出给维护者手动执行，已发布的版本绝不移动。定时任务没有判断「升补丁 / 次版本 / 主版本」的能力，也不该握着发布凭据，它只负责提醒。
- 收到 issue 时：`npm run release:preflight` 过闸门 → 按「阶段一 / 阶段二」发布，或把分支同步回已发布版本 → `workflow_dispatch` 重跑一次确认回到 `ok` → 关 issue。

## 版本号策略（测试版本 → 发布版本）

- **基线 = 代码库当前版本**（`package.json` 版本，即最近一次发布）。测试/调试迭代一律在基线上挂 `-dev.<序号>`，序号从 1 递增、不复用，`npm pack` 产物随之换名。
- 为什么要升版本：pnpm 对 `dsh plugin add <同名同版本 tarball>` 会判「Already up to date」跳过、**不换包**，只有换版本号才能保证调试包真正部署。
- `dsh plugin add` 后务必用 `dsh plugin ls` 或核对 `node_modules/<pkg>/package.json` 的版本号确认已替换。
- **测试完成要发版时，在基线上按「跨度和力度」决定升级幅度**（不以 dev 序号原号发布）：
  - 小 bug 修复 / 小功能改动 → 升**补丁号**（`5.2.0` → `5.2.1`）；
  - 大功能新增 / 影响面较广 → 升**次版本号**（`5.2.0` → `5.3.0`）；
  - 破坏性升级 / 阶段性架构变更 → 升**主版本号**（`5.2.0` → `6.0.0`）。
  - 跨档并存时按最高档计；归属拿不准时**先向用户确认再发版**，禁止未确认跨度直接升主版本。
- **发布版本成为新基线**，下一轮测试从 `<新基线>-dev.1` 重新起序。

## 包内容

`package.json` 的 `files` **只放运行时**：`lib`（含浏览器半 `client.js`）、`cordis.patch.yml`、`LICENSE`、两份 README（npm 页要渲染）、`package.json` 本身——实测 22 个文件 / 约 186 kB。文档、测试、门禁脚本、`release-test`、`AGENTS.md` 与截图**都不进包**（它们是仓库的开发资料，不是用户运行需要的东西）；`test:release` / `support:*` / `release:preflight` 这些命令因此在 tarball 里不可用，只能在工作树里跑。

README 里指向文档的链接一律用 GitHub 绝对地址（`blob/dev/doc/...`），截图用 `raw.githubusercontent.com/...`，这样 npm 页面上也能点开、看到图——相对链接在 tarball 里会断。`doc/SUPPORT-MATRIX.md` 是生成物（输入只有 `release-test/matrix.json` 与提交的 `evidence-summary.json`），只在仓库里阅读。

`prepublishOnly` = `npm run check && npm run check:ui && npm run test:unit && npm run check:docs && npm run check:secrets && npm run release:preflight`——发布前自动跑全套（语法 / 客户端离屏门禁 / 全部单测 / 文档 / 脱敏 / 发版闸门），不只是原来那三样。
