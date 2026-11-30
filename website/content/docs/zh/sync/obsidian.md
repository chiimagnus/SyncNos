---
title: Obsidian
description: 把内容同步到 Obsidian，并设置笔记与图片的保存位置。
---

SyncNos 通过 Obsidian 的 **Local REST API** 插件，把已保存的 AI 对话、网页文章和视频内容写入本地笔记库。

## 1. 安装插件

在 Obsidian Desktop 的 **设置 → 第三方插件** 中安装并启用 **Local REST API**。

![安装 Obsidian Local REST API 插件](/assets/docs/obsidian/obsidian-install-plugin.png)

## 2. 开启本机 HTTP

在插件设置中开启 **Non-encrypted / Insecure HTTP server**。默认地址：

```text
http://127.0.0.1:27123
```

保持 `127.0.0.1` 或 `localhost`，不要开放到局域网。

![启用本机 HTTP 服务](/assets/docs/obsidian/obsidian-enable-insecure-http.png)

## 3. 连接 SyncNos

复制插件的 **API Key**，打开 **SyncNos → 设置 → Obsidian**：

- **Base URL**：通常保持默认地址
- **API Key**：粘贴刚复制的 key
- **Auth Header**：保持 `Authorization`

点击 **测试**。成功后即可手动同步或开启自动同步。

![在 SyncNos 中配置 API Key](/assets/docs/obsidian/obsidian-copy-api-key.png)

## 文件夹

打开设置中的 **文件夹**，参照[Markdown 文件夹](/docs/sync/#markdown-文件夹)配置正文、附件和域名分类。

## 笔记迁移与冲突

切换域名分类后，下次同步会在同一正文根目录内迁移身份匹配的笔记，写入成功后才清理旧笔记。
更换正文根目录时，旧目录中的笔记不会自动迁移。

修改附件目录会更新图片引用，但不会自动删除旧图片。
请保留笔记中的 `syncnos` 元数据：目标路径已有无法确认归属的笔记时，同步拒绝覆盖。
请检查冲突文件，改用空闲目录或妥善移走冲突文件后重试。
手动编辑过的受管笔记仍可能被更新，重新同步前请备份。

## 遇到问题

- `Failed to fetch`：确认 Obsidian、插件和本机 HTTP 都已运行。
- `401` / `403`：重新复制 API Key，并确认 Auth Header。
