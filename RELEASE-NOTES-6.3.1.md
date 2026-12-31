# dsh-dbhub-live 6.3.1

## 修复

- 修复 DSH 0.4.0-alpha.2 及以上版本中，插件停在 `pending (waiting for service: timer)` 而无法激活的问题。
- 修复 DSH 0.4.0 起工作区存储 v3 导致已有 dbhub 连接不显示、页面空白的问题。

## 兼容性

- 支持矩阵扩展至 0.4.1-alpha.1：0.4.0 全部构建（alpha.1 至 rc.2）与 0.4.1-alpha.1 纳入实测；旧版本线以最新支持的 0.3.0-rc.5 为基线。

## 升级提示

- 已有连接、凭据引用、只读设置和 SSH 隧道配置保持不变。
- DSH 版本要求不变：0.2.1 及以上。

---

# dsh-dbhub-live 6.3.1

## Fixed

- Fixed the plugin staying at `pending (waiting for service: timer)` and failing to activate on DSH 0.4.0-alpha.2 and newer.
- Fixed existing dbhub connections not showing and the page appearing blank because of the DSH 0.4.0 workspace storage v3 format.

## Compatibility

- The support matrix is extended to 0.4.1-alpha.1: every 0.4.0 build (alpha.1 through rc.2) and 0.4.1-alpha.1 are verified; historical versions use the newest supported 0.3.0-rc.5 as their baseline.

## Upgrade notes

- Existing connections, credential references, read-only settings and SSH tunnel settings are preserved.
- DSH requirement is unchanged: 0.2.1 or later.
