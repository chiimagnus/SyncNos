---
title: 思源笔记
description: 使用思源笔记内置 API 同步 AI 对话、网页剪藏和视频。
---

## 连接

1. 打开思源笔记，在 **设置 → 关于** 中复制 API Token，并确认内核地址（本机默认 `http://127.0.0.1:6806`）。
2. 在 SyncNos 的 **设置 → 思源笔记** 中填写地址和令牌，保存后查找已打开的笔记本。
3. 选择笔记本 ID。如需写入指定父文档，填写其文档 ID；留空写入笔记本根目录。保存并测试连接。

远程内核建议使用 HTTPS。当前实现使用思源 v3.8.12 的 API。

## 同步

选中一条或多条内容，选择同步到思源笔记。开启自动同步后，新的采集和内容更新也会进入同步队列。

SyncNos 保留本地数据，按内容身份写入稳定的思源文档 ID。正文、来源链接及可用图片会同步到思源，无变化时不重复写入。
若远端文档被编辑、移动或删除，SyncNos 会报告冲突，不会主动覆盖或删除该文档。正文更新会替换文档子块。

## CLI

API Token 通过扩展设置配置，不通过 CLI 传递。

```sh
syncnos siyuan config get
syncnos siyuan notebooks list
syncnos siyuan test
syncnos sync 123 --to siyuan
syncnos sync status --provider siyuan
```
