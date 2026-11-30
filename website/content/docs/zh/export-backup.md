---
title: 导出与备份
description: 导出可读文件，或创建以后可以恢复到 SyncNos 的 Backup。
---

- 想拿到普通文件：使用 **Markdown / JSON 导出**
- 想恢复或迁移 SyncNos：使用 **Backup**
- 想持续更新外部服务：[使用同步](/docs/sync/)

## 导出

在 Popup 或本地库中导出选中的内容为 Markdown 或 JSON。
浏览器仅生成一个文件时直接下载 `.md` 或 `.json`；多个文件（包括独立图片附件）打包为 ZIP。
缺失图片不阻止正文导出。

[CLI 导出](/docs/cli/)始终生成 ZIP；Backup 也始终是独立的 ZIP 恢复包。

导出 AI 对话为 Markdown 后，可以通过消息标题快速查找内容。

## Backup

打开 **设置 → Backup** 创建恢复包。

普通 Backup 包含可恢复的本地内容和设置，但不包含认证凭据。

迁移到另一台设备或浏览器 Profile 时，可以勾选 **包含私密数据（用于迁移）**。
这会把可迁移的登录凭据一并放进 Backup；该选项默认关闭。

Full Backup 不会被 SyncNos 额外加密，请像密码文件一样保管。

## 恢复

导入 Backup 会合并到当前本地库，不会先清空现有内容。
备份中包含的设置和 Full Backup 中的凭据可能覆盖当前配置。
恢复后请先核对连接账号和同步目标；凭据失效时重新连接。
