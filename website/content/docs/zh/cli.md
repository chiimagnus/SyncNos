---
title: CLI & AI SKILL
description: 让 AI Agent 通过 SyncNos CLI 使用浏览器中的 SyncNos 数据。
---

普通使用不需要 CLI。需要 AI Agent 使用 SyncNos 时：

## 1. 安装 CLI

```bash
npm install -g @chiimagnus/syncnos@latest
syncnos install
syncnos doctor
```

然后在目标浏览器 Profile 中开启：

**设置 → CLI & AI SKILL → 本地访问 → 启用 SyncNos CLI**

使用时保持该浏览器 Profile 运行。

## 2. 安装 AI SKILL

- [中文 Skill](https://github.com/chiimagnus/SyncNos/tree/main/skills/syncnos-zh)
- [English Skill](https://github.com/chiimagnus/SyncNos/tree/main/skills/syncnos)

安装到 AI Agent 的 Skills 目录即可。使用实际执行版本的 `syncnos --help` 发现命令，再查看其声明的子命令帮助；连接问题用 `syncnos doctor`。
文件输出规则见[导出与备份](/docs/export-backup/)，目录配置见[同步概览](/docs/sync/)。
