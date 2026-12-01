---
title: 同步概览
description: 把本地内容同步到 Notion、Obsidian、思源笔记、飞书或 GitHub。
---

同步是可选的；不连接外部服务也可以正常使用 SyncNos。

## 选择目标

| 目标 | 适合场景 |
| --- | --- |
| [Notion](/docs/sync/notion/) | 按内容类型整理到数据库，支持默认或自建集成连接 |
| [Obsidian](/docs/sync/obsidian/) | 本地 Markdown 笔记，可自定义目录及按域名分类 |
| [思源笔记](/docs/sync/siyuan/) | 思源工作空间文档，支持搜索保存位置并在原文档保留双链更新 |
| [飞书](/docs/sync/feishu/) | 飞书云文档 |
| [GitHub](/docs/sync/github/) | Markdown 仓库，可自定义目录及按域名分类 |

在设置中选择目标，开启顶部的同步开关，即可配置连接和自动同步。
关闭后会隐藏相关设置，保留连接和配置，且不会删除已同步内容。

每个目标都支持手动同步，并可单独开启自动同步。本地内容始终保留在 SyncNos。

如果在目标平台手动修改过笔记，同步前请注意保存这些修改。

只想拿到文件或做恢复时，使用[导出与备份](/docs/export-backup/)。

同步失败不会删除本地内容；修复连接或权限后重新同步即可。

## Markdown 文件夹

在 **设置 → Obsidian / GitHub → 文件夹** 中，分别设置 AI 对话、网页剪藏和视频脚本的正文及附件目录。
按 Enter 或移开光标保存；两个服务的配置相互独立。

默认正文目录：

| 内容 | Obsidian | GitHub |
| --- | --- | --- |
| AI 对话 | `SyncNos-AIChats` | `AIChats` |
| 网页剪藏 | `SyncNos-WebArticles` | `WebArticles` |
| 视频 | `SyncNos-Videos` | `VideosScripts` |

路径相对于笔记库或仓库根目录，支持多级目录及空格；不要使用绝对路径或越出根目录。

开启 **按域名创建子文件夹**（默认关闭），例如正文目录为 `AI`：

- 关闭：`AI/chatgpt-Example-0123456789.md`
- 开启：`AI/chatgpt.com/chatgpt-Example-0123456789.md`

文件名为「来源标识-标题-10 位稳定标识.md」，示例中的标识仅作示意。
域名取自原始内容链接，去掉 `www.`，保留其它子域名；无法使用的域名不创建子目录。

附件目录留空或填 `.` 时，图片跟随正文；填 `assets` 时，图片直接保存到根目录下的 `assets/`，
不再按域名分类。三类内容可共用同一附件目录，图片链接会自动更新。

更改目录或分类开关不会立即搬迁所有历史文件。下次同步单条内容时，按
[Obsidian](/docs/sync/obsidian/#笔记迁移与冲突) 或 [GitHub](/docs/sync/github/#文件迁移与冲突) 的规则处理。
