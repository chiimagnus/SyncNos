---
title: 思源笔记
description: 使用思源笔记内置 API 同步 AI 对话、网页剪藏和视频。
---

## 连接

1. 打开思源笔记，在 **设置 → 鉴权** 中复制 API Token，并确认内核地址（本机默认 `http://127.0.0.1:6806`）。
2. 在 SyncNos 的 **设置 → 思源笔记 → 授权** 中填写地址和令牌，输入后自动保存并读取已打开的笔记本。
3. 在目标中选择笔记本。如需写入指定父文档，填写其文档 ID；留空则使用笔记本根目录。在账户中测试连接。

远程内核建议使用 HTTPS。当前实现使用思源 v3.8.12 的 API。

## 同步

选中一条或多条内容，选择同步到思源笔记。开启自动同步后，新的采集和内容更新也会进入同步队列。

首次同步各类内容时，SyncNos 自动创建对应的思源原生数据库：

- **SyncNos-AI Chats**：AI 来源、最后活动时间、原始链接。
- **SyncNos-Web Articles**：最后活动时间、链接、作者、发表时间和评论线程数。
- **SyncNos-Videos**：平台、最后活动时间、链接、作者、时长和封面。

点击数据库条目即可阅读完整正文，包括可用图片和评论。来源信息保存在数据库属性中，不在正文中添加无关文字。数据库默认按最后活动时间排序，可在思源中自行筛选或调整视图。

SyncNos 保留本地数据，重复同步复用原文档并更新数据库属性。远端文档被编辑、移动或删除时会报告冲突，不会主动覆盖或删除该文档。

## CLI

API Token 通过扩展设置配置，不通过 CLI 传递。

```sh
syncnos siyuan config get
syncnos siyuan notebooks list
syncnos siyuan test
syncnos sync 123 --to siyuan
syncnos sync status --provider siyuan
```
