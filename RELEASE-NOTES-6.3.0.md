# dsh-dbhub-live 6.3.0

## 新增

- 支持在对话里配置数据库：提供数据库类型、主机、端口、库名、账号、密码中的任意部分，或粘贴 JDBC / URL 连接串；信息齐全后自动保存并试连，缺失字段逐项询问。
- 同一主机下更换数据库时，可以沿用已有密码，无需重新输入。
- 插件详情页和启用插件后的引导卡增加「安装 dbhub」入口；安装进度在离开页面、切换页面或刷新页面后保留，失败可重试。
- 默认 npm 软件源下载失败后，可改用 npmmirror 镜像重试；该重试只对当次安装生效，正常安装仍跟随本机的 npm registry / `.npmrc` / 代理设置。
- dbhub 运行时升级到 `@bytebase/dbhub@2.2.0`。

## 修改

- 连接信息不全时，直接在对话里询问缺失字段，不再弹出「输入完整 DSN / 填写分项 / 扫描项目配置文件」的选择框。
- 移除「留空（使用默认库）」「空账号」等实际会将字段设为空的选项；数据库名和账号必须提供真实值，只有明确说明没有密码时才按无密码处理。
- 空工作区不再提示扫描项目配置文件；仅在检测到候选文件且用户同意后才进行扫描。
- 尚未安装 dbhub 运行时也可以先保存连接信息，首次查询时再提示安装。

## 修复

- 只有 1～2 个连接时，连接卡片会占用整行宽度：连接串完整显示，不再出现中间省略号或右侧大片空白，并且可以选中复制。

## 升级提示

- 已有连接、凭据引用、只读设置和 SSH 隧道配置保持不变。
- DSH 版本要求不变：0.2.1 及以上。插件详情页和启用引导卡中的安装入口需要 DSH 0.3.x；旧版本可用设置页中的「安装 dbhub」。
- 对话中粘贴的密码或连接串会进入会话上下文；插件的回执、连接列表和错误信息不会显示这些内容。
- dbhub 运行时固定为 `@bytebase/dbhub@2.2.0`，仍不会自动更新。

---

# dsh-dbhub-live 6.3.0

## Added

- Configure a database from the chat: give any of database type, host, port, database, user and password, or paste a JDBC / URL connection string. When the details are complete the connection is saved and tested; only missing fields are asked for.
- Changing the database on the same host reuses the existing password, with no need to enter it again.
- The plugin detail page and the activation guide card now offer an "Install dbhub" entry; install progress survives navigation and page refresh, and a failed install can be retried.
- When the default npm registry cannot download the runtime, retry with the npmmirror mirror. The retry applies to that install only; normal installs still follow the machine's npm registry / `.npmrc` / proxy settings.
- dbhub runtime upgraded to `@bytebase/dbhub@2.2.0`.

## Changed

- When connection details are incomplete, the missing fields are asked for directly in the chat instead of showing the "full DSN / fields / scan project config" choice dialog.
- Removed the blank-value choices ("leave empty to use the default database", "empty user") that silently produced empty fields; database and user must be real values, and only an explicit "no password" is treated as passwordless.
- An empty workspace no longer suggests scanning project config files; the scan only starts after candidate files are found and the user consents.
- Connection details can be saved before the dbhub runtime is installed; installation is offered on the first query.

## Fixed

- With only one or two connections, the connection card now spans the available width: the connection string is shown in full, with no middle ellipsis or large empty area, and remains selectable for copying.

## Upgrade notes

- Existing connections, credential references, read-only settings and SSH tunnel settings are preserved.
- DSH requirement is unchanged: 0.2.1 or later. The install entry points on the plugin detail page and activation guide need DSH 0.3.x; older versions can use "Install dbhub" on the settings page.
- Passwords or connection strings pasted into the chat become part of the conversation context; the plugin's receipts, connection list and error messages do not show them.
- The dbhub runtime is pinned to `@bytebase/dbhub@2.2.0` and still does not update itself.
