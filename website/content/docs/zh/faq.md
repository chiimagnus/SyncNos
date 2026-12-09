---
title: 排障与常见问题
description: 采集、同步或快捷键遇到问题时，从这里查找解决办法。
---

## 采集不完整

- **AI 对话缺少历史**：打开对话后手动保存一次；自动保存不会主动补齐旧消息。
  详见[采集 AI 对话](/docs/capture-ai-chats/)。
- **自动保存未触发**：确认平台支持自动保存，并检查 **设置 → 通用 → AI 对话 → 自动保存 AI 对话**。
- **ChatGPT 高级采集失败**：确认已登录，且当前不是分享页或临时聊天，然后重试。
- **图片缺失**：远端图片可在详情页使用 **更多 → 缓存图片** 重试；上传图片缺失时见[采集 AI 对话](/docs/capture-ai-chats/)。
- **视频字幕缺失**：检查播放器字幕是否开启，见[采集视频](/docs/capture-videos/)。

## 快捷键不生效

在[快捷键](/docs/shortcuts/)中检查操作是否可用、键位是否冲突。
保存页面等浏览器快捷键需要在浏览器的扩展快捷键设置中配置。

## 同步失败

检查对应平台的连接与权限，再重新同步；本地内容不会因此删除。
具体步骤见[同步说明](/docs/sync/)。
Notion 授权服务不可用或找不到目标页面时，见 [Notion 连接与同步](/docs/sync/notion/)。
飞书提示缺少刷新令牌、授权失败或没有云空间权限时，见[飞书配置与排障](/docs/sync/feishu/#遇到问题)。
文件路径冲突时，见 [Obsidian](/docs/sync/obsidian/#笔记迁移与冲突) 或 [GitHub](/docs/sync/github/#文件迁移与冲突)。

## 更新与反馈

- [GitHub Releases](https://github.com/chiimagnus/SyncNos/releases)
- [GitHub Issues](https://github.com/chiimagnus/SyncNos/issues)
