---
title: GitHub
description: 把 SyncNos 内容以 Markdown 同步到 GitHub 仓库。
---

## 连接

1. 打开 **SyncNos → 设置 → GitHub**。
2. 点击 **Connect** 完成授权。
3. 按提示为需要的账号或仓库安装 SyncNos GitHub App。
4. 选择仓库和分支。
5. 点击 **Test**。

如果空仓库尚未初始化，先使用 **Initialize repository**。

## 保存位置

与 Obsidian 一样，AI 对话、网页剪藏、视频字幕可以分别设置正文目录和附件目录。
默认正文目录为 `AIChats`、`WebArticles`、`VideosScripts`；附件目录留空或填 `.` 时，图片与正文保存在同一目录。

目录相对于仓库根目录，可以使用多级路径。例如正文目录填 `Notes/AIChats`，附件目录填 `SyncNos-Assets`。
三类内容的附件目录填相同路径即可共用；图片链接自动计算相对路径。
修改目录后，下次同步该条内容时会在同一仓库和分支中迁移已记录的受管文件，包括此前的 `.assets` 目录中的图片。成功提交才更新本地映射，不会立即批量搬迁全部文件。

开启 **按域名创建子文件夹**（默认关闭）后，例如 `AI/chatgpt.com/example.md`。
保留有意义的子域名，去掉 `www.`；没有可用域名时仍使用原目录。附件留空时跟随笔记，自定义附件目录不变。
开关改变后，下次同步该条内容时迁移受管文件。

## 同步与断开

连接成功后可以手动同步或开启自动同步。SyncNos 会把 Markdown 和附件写入所选仓库与分支。

**Disconnect** 只断开 SyncNos 中的连接；撤销 GitHub 授权或卸载 App 需要到 GitHub 操作。

## 遇到问题

- 看不到仓库：检查 GitHub App 的仓库权限后刷新列表。
- 没有写权限：确认 App 和当前账号都能写入目标仓库。
- 找不到分支：选择已存在的分支或默认分支。

同步失败不会删除本地内容。
