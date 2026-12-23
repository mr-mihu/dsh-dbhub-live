# dsh-dbhub-live

**简体中文** · [English](README.en.md)

[![npm version](https://img.shields.io/npm/v/dsh-dbhub-live)](https://www.npmjs.com/package/dsh-dbhub-live)
[![npm downloads](https://img.shields.io/npm/dt/dsh-dbhub-live)](https://www.npmjs.com/package/dsh-dbhub-live)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Built on DBHub](https://img.shields.io/badge/Built_on-DBHub-22a05a)](https://github.com/bytebase/dbhub)

[DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) 的数据库插件：装上它，对话里的 AI 就能直接查你的库。连接也可以直接在对话里配：把类型 / 主机 / 端口 / 库名 / 账号 / 密码（或一段 JDBC / URL 连接串）告诉它，缺什么它只问什么。**插件返回的回执、连接列表和错误从不显示密码或完整连接串**；模型默认只知道「哪个工作区的哪个环境」以及类型 / 主机 / 端口 / 库名这类元数据。当然，你亲手粘进对话的凭据会进入会话上下文，请自行决定是否这样提供。底层是 [DBHub](https://dbhub.ai)，支持 **MySQL · PostgreSQL · MariaDB · SQLite · SQL Server**。

<details>
<summary>📷 界面预览</summary>

![在对话里问「最近 7 天各城市销售额」，AI 通过 dbhub 工具查库后直接给出结果表](https://raw.githubusercontent.com/mr-mihu/dsh-dbhub-live/dev/doc/images/promo-6.1.0/08-chat-query.png)

</details>

## 功能

| 功能 | 一句话 | 详情 |
| --- | --- | --- |
| 多连接 / 多工作区 | 一个工作区可挂多个环境（`default` / `prod` / `dev`…，名字支持中文），各自独立、不串库。 | [连接管理](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#三连接管理) |
| 对话里配连接 | 直接告诉 AI 连接信息，或贴一段 JDBC / URL 连接串；已经给的直接用，缺什么才问什么，保存后自动试连。 | [对话优先配置](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#63-对话优先配置) |
| 只读模式与 SSH 隧道 | 按环境开启：只读由 dbhub 原生拒绝写操作，隧道让跳板机后面的库也能连。 | [环境选项](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#十二环境选项与上游能力门槛) |
| 安装 dbhub 运行时 | 设置页顶部、插件详情页和启用后的引导卡都能点安装；有进度、可重试，默认源失败时可用 npmmirror 镜像重试。 | [运行时安装](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#五执行与运行保障) |
| `@` 选数据源 | 打 `@` 列出当前工作区的连接；别的库按 Tab 进「其他工作区的连接」。一条消息可引用多个，各自落在自己的库上。 | [多选引用](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#十五输入框-数据源引用一条消息可多选) |
| 结果行数上限 | 全局设一个默认上限（单次调用可用 `maxRows` 覆盖），免得一次 `select *` 把整张表灌进上下文。 | [上限与落点](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/CLIENT.md#环境选项的落点只读-ssh-结果行数上限) |
| 排序与复制 | 行可拖拽排序、拖到别的工作区、一键复制；只有行首手柄能拖，行内文字照常选中复制。 | [排序与复制](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#二十一数据源拖拽排序跨工作区移动与复制) |
| 结果导出 | 结果行多时写成 CSV / JSON 文件，对话里只回摘要和路径。 | [导出规则](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#二十查询结果导出csv-json) |
| 连接列表与测试 | 连接多了能搜能排；单条或一键测试，测的是该环境真正生效的连接。 | [搜索 / 排序 / 批量测试](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#十七连接列表的搜索-排序-批量测试) |
| 口令存 DSH 凭据库 | 数据库密码与 SSH 口令只存 DSH 凭据库，连接文件里只有引用名。 | [口令同源](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#十九数据库口令与-ssh-口令同源dsh-凭据库) |

配置页适配 **弹窗 / 宽屏 / 小屏** 三种承载。

<details>
<summary>只读模式与 SSH 隧道（两张表）</summary>

**只读模式 × 会话权限**——两者独立，同时生效：

| 环境只读 | 会话权限 | 写语句 | 读语句 |
| --- | --- | --- | --- |
| 开 | 任意 | dbhub 直接拒绝（`READONLY_VIOLATION`） | 正常执行 |
| 关 | 完全权限 | 直接执行，**不弹窗** | 正常执行 |
| 关 | 工作区内修改 | 每次写入弹窗确认 | 正常执行 |
| 关 | 仅可查看 | 直接拒绝（不启动 dbhub） | 正常执行 |

只读模式**只能由你关闭**，模型不能关。

**子智能体按主输入框那档走**：委派时子任务会继承你选的那一档，不再单独判断。

| 你在主输入框选的 | 子智能体写库 | 说明 |
| --- | --- | --- |
| 完全权限 | 直接执行，不弹窗 | 与主会话一致，无需额外确认 |
| 工作区内修改 | 弹窗（显示在**主会话**里，并标明是子任务发起） | 子会话自身弹不出窗，请求转给发起它的主会话 |
| 仅可查看 | 直接拒绝 | 与主会话一致 |

委派的子任务已经没有可用的主会话时（例如那一轮已结束），写入会**立即**返回「子任务没有可用的授权通道」，不会挂到超时。

**SSH 隧道字段**——口令由 DSH 凭据库保管，只在界面输入、不回显：

| 字段 | 说明 |
| --- | --- |
| SSH 主机 | 域名或 IP；不要填 `~/.ssh/config` 里的别名 |
| 端口 | 默认 `22` |
| SSH 用户 | 登录跳板机用的账号 |
| 认证方式 | 密钥（路径留空用 `~/.ssh/id_ed25519`）或密码 |
| ProxyJump | 可选，只支持一跳，`[user@]host[:port]` |

连接串里的地址要写**从跳板机看过去**的地址——这是隧道连不上最常见的原因。

</details>

<details>
<summary>模型侧访问策略（点开）</summary>

- 本插件里配置过的库只走 `dbhub_*` 工具，不绕道命令行客户端、脚本或其它 MCP。
- 只读被拒后不得换途径写入；本插件不支持的库（MongoDB / Redis / Oracle 等）交给你的其它插件。
- 这是一条**提示词层面的软约束**；只读本身由 dbhub 硬拒绝。

完整表述见 [访问策略](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/REQUIREMENTS.md#十四模型侧数据库访问策略提示词约束)。

</details>

<!-- release-test:versions:begin -->
## 支持的版本范围

**DSH 0.2.1 起（0.2.1 / 0.2.2 / 0.2.3 / 0.3.0 / 0.4.0 共 5 条版本线，含预发布）** — 10 个构建已覆盖，实测通过（最近验证 2026-12-23）。

> 口径：0.2.x 每个版本号一条（取该线最新构建）；0.3.0 起每个 rc / alpha 构建单独一条并保留证据。出现 0.3.1 这类新版本号后，旧 0.3.0 行的标题才归一为 0.3.0，rc 明细仍在。

<details>
<summary>逐版本实测明细（点开查看）</summary>

| DSH 版本 | 实测构建 | 界面 | 启动 | 硬检查 | 结论 | 最近验证 |
| --- | --- | --- | --- | --- | --- | --- |
| `0.2.1` | `0.2.1-rc.5` | 新版 | 23.9s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.2.2` | `0.2.2-rc.5` | 新版 | 21.0s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.2.3` | `0.2.3-alpha.4` | 新版 | 53.6s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-alpha.1` | 新版 | 4.9s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-rc.1` | 新版 | 42.1s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-rc.2` | 新版 | 50.4s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-rc.3` | 新版 | 25.3s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-rc.4` | 新版 | 50.2s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.3.0` | `0.3.0-rc.5` | 新版 | 26.3s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |
| `0.4.0-alpha.1` | `0.4.0-alpha.1` | 新版 | 6.4s | 21 | ✅ 通过 | 2026-12-23 · 2e1adb3f |

</details>

完整证据、判定规则与已知偏差见 [doc/SUPPORT-MATRIX.md](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/SUPPORT-MATRIX.md)。
<!-- release-test:versions:end -->

## 安装

```bash
dsh plugin --profile web add dsh-dbhub-live        # web 端
dsh plugin --profile desktop add dsh-dbhub-live    # 桌面端
```

没有 `dsh` 命令就在前面加 `npx @deepseek-ai/dsh`；桌面端也可以在 **左侧菜单 → 插件** 页里搜索安装。装完**重启 `dsh web`**。第一次使用还差一个 **dbhub 运行时**：在插件详情页点「安装 dbhub」（标题下方会显示「需要安装运行时」），或到 **设置 → DBHub 数据库工具** 顶部点「安装 dbhub」。它固定为 `@bytebase/dbhub@2.2.0`，约 75 MB，只装一次，之后不会自动更新；安装中和失败后都有就地提示、重试入口。也可以先添加数据库连接，在第一次查询时按 DSH 的授权弹窗安装。

## 快速开始

1. 首次使用先装 **dbhub 运行时**：在插件详情页点「安装 dbhub」（标题下方会显示「需要安装运行时」），或到 **设置 → DBHub 数据库工具** 顶部点「安装 dbhub」（进度由 DSH 持有，离开页面也不会丢，失败可重试 / 必要时改用 npmmirror 镜像重试）。也可以先添加数据库连接，在第一次查询时按 DSH 的授权弹窗安装。
2. **直接说就行**：`帮我查 users 有多少条`。当前工作区没有连接时，AI 会检查你已经给了什么、只问缺的字段（类型 / 主机 / 端口 / 库名 / 账号 / 密码；库名和账号需要真实值，密码确实没有的话直接告诉它“无密码”）。也可以直接把连接串粘给它，例如 `jdbc:mysql://db.example.com:3306/app?user=app&password=…`，它解析后会直接配置。
3. 想手动配也可以：**设置 → DBHub 数据库工具 → ＋ 添加连接**（工作区里已有 `mise env` 或 `.env` 的 `DSN` / `DB_*` 会自动发现）；连接保存时插件会自动试连并回执结果，也可以点行内的测试按钮跑一次 `SELECT 1`。
4. 成功后就可以查询：`查一下 orders 表最近 10 条`。

> **凭据给不给、怎么给由你决定。** 更稳妥的方式仍然是在设置页输入密码；如果你选择在对话里粘连接串或密码，插件会把用户已给的原文用于配置（`dsn` / `password` 参数），并且在任何回执 / 连接列表里屏蔽掉。但粘过的内容会留在会话上下文里，请自行权衡。

## 升级与回退

升级：`dsh plugin --profile web up dsh-dbhub-live@<版本>`。**破坏性变更写在各版本的 [GitHub Releases](https://github.com/mr-mihu/dsh-dbhub-live/releases) 里**，升级前看一眼；更早的摘要见 [CHANGELOG](https://github.com/mr-mihu/dsh-dbhub-live/blob/dev/doc/CHANGELOG.md)。**不支持回退到 6.0 之前**：数据库口令已迁到 DSH 凭据库，旧版本读不到。

## 数据位置

`~/.dsh/storages/dsh-dbhub-live/`（按 `DSH_HOME` 隔离，同一实例的多个 profile 共享）：`credentials.json` 是连接表（**不含口令**），`exports/` 是导出的结果文件。**口令都在 DSH 凭据库** `~/.dsh/.credentials.yaml`，连接表里只有引用名。要彻底清空就删掉上面整个目录。

## 故障排查

<details>
<summary>首次使用最常见的几条（点开）</summary>

| 现象 | 处理 |
| --- | --- |
| 面板一直「读取不到插件状态」或看不到连接 | 到 **设置 → 插件** 确认这一行是启用状态；刚升级过版本就重启一次 DSH。工具调用不受影响。 |
| 某个连接认证失败 | 只影响该环境这一次调用：到配置页改口令，或直接在对话里把新的连接信息告诉 AI（在对话里给出的凭据会留在会话上下文），其它连接照常。 |
| 隧道配好了还是连不上 | 先点「测试 SSH 隧道」：报**数据库层**错误说明隧道已通，问题在后面的库（认证 / 库名 / 地址）；连接串里的地址必须是**从跳板机看过去**的地址——这是最常见的原因。 |
| 导出失败 | 回执会给出错误码并改回内联结果，查询本身不失败；多半是 `exports/` 没写权限或磁盘满。 |
| 提示 dbhub 版本过旧 | 只读与 SSH 隧道需要 dbhub 1.4.0+：升级 dbhub，或删掉 `~/.dsh/storages/dsh-dbhub-live/dbhub-runtime` 后让它重新问你要不要安装。 |
| 授权弹窗放在那儿没点，会自己消失吗 | **不会**。写语句的授权弹窗会一直等，直到你点「允许」或「拒绝」，或你中断本轮——只有这两种才算你的决定。忘了点也不会变成「AI 被拒绝」。 |
| 第一次安装 / 第一次查询时提示「安装 dbhub 运行时」 | 装的是固定版本 `@bytebase/dbhub@2.2.0`（含 4 个驱动，约 75 MB），只装一次、之后不做任何自动更新。安装会走 **npm 软件源，不访问 GitHub**；默认跟随本机 npm 的 registry / `.npmrc` / 代理设置。若默认源失败，提示里可点「改用 npmmirror 镜像重试」。拒绝安装就不下载，查询会返回一条可行动的说明；想自己装就先 `npm i -g @bytebase/dbhub@2.2.0`，插件会优先用 PATH 里那份。 |

升级之后出现的问题（行为变化、兼容性、回退）见对应版本的 [GitHub Releases](https://github.com/mr-mihu/dsh-dbhub-live/releases)。

</details>

## 卸载

```bash
dsh plugin --profile web remove dsh-dbhub-live      # web 端
dsh plugin --profile desktop remove dsh-dbhub-live  # 桌面端
```

桌面端也可以在插件页直接卸载。卸载不会删连接与凭据（见「数据位置」）。

## 许可证

[MIT](./LICENSE)
