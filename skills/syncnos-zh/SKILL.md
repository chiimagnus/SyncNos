---
name: syncnos-zh
description: 使用 SyncNos CLI 采集、检索、管理、引用、同步和导出 AI 对话、网页文章与视频字幕，或备份和恢复资料库。
---

# SyncNos

先通过实际执行版本的 `syncnos --help` 发现能力；具体用法查阅该版本声明的子命令帮助
及 `capabilities`，不另行维护命令手册。旧版本未声明子命令帮助时不要盲目试跑。

- Extension 是业务真源，不绕过 CLI 直接读写 IndexedDB、私有存储、浏览器 Profile
  或底层 runtime message。
- 确认目标在线浏览器实例。使用返回的身份和 opaque cursor；歧义时不猜测目标，
  仅在用户要求时持久化新的默认实例。
- 按 JSON 错误和最终业务状态处理结果。连接问题用 `doctor`，候选原因不等于已证实根因；
  仅在授权内修复自身注册并核对实际可达性。
- 只有确需网页上下文时使用浏览器 Skill：精确网页选区、Local CLI Integration 权限手势、
  Provider 批准、用户自行输入 Notion 手动连接令牌或用户要求插入 composer。
  不伪造 locator 或绕过授权。必要时阅读
  [CLI 安装指南](https://chiimagnus.github.io/SyncNos/docs/cli/)。
- 独立验证采集正文、字幕、写入、导出及同步结果，不以命令成功代替真实结果。
  不确定或部分成功时先核对再重试；保留已有凭据、用户数据和无关实例。
