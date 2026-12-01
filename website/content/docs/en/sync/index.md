---
title: Sync
description: Sync local content to Notion, Obsidian, SiYuan, Feishu, or GitHub.
---

Sync is optional; SyncNos works without any external service.

## Choose a destination

| Destination | Best for |
| --- | --- |
| [Notion](/docs/en/sync/notion/) | Databases by content type; default or self-managed connection |
| [Obsidian](/docs/en/sync/obsidian/) | Local Markdown notes with configurable folders and domain grouping |
| [SiYuan](/docs/en/sync/siyuan/) | SiYuan workspace documents with searchable save locations and in-place updates |
| [Feishu](/docs/en/sync/feishu/) | Feishu cloud documents |
| [GitHub](/docs/en/sync/github/) | Markdown repositories with configurable folders and domain grouping |

Select a destination in Settings and turn on the top sync switch to configure its connection and auto-sync.
Turning it off hides its settings without deleting the connection, configuration, or synced content.

Each destination supports manual sync and optional auto-sync. Local content stays in SyncNos.

If you edited notes in a destination, preserve those changes before syncing again.

Use [Export & backup](/docs/en/export-backup/) when you only need files or recovery.

A sync failure does not delete local content. Fix the connection or permission and retry.

## Markdown folders

Under **Settings → Obsidian / GitHub → Folders**, set separate note and attachment folders for AI chats,
web clips, and video scripts. Press Enter or move focus away to save. Each destination has its own settings.

Default note folders:

| Content | Obsidian | GitHub |
| --- | --- | --- |
| AI chats | `SyncNos-AIChats` | `AIChats` |
| Web clips | `SyncNos-WebArticles` | `WebArticles` |
| Videos | `SyncNos-Videos` | `VideosScripts` |

Paths are relative to the vault or repository root. Nested folders and spaces are supported.
Do not use absolute paths or paths outside the root.

Enable **Group by domain** (off by default). For a note folder named `AI`, for example:

- Off: `AI/chatgpt-Example-0123456789.md`
- On: `AI/chatgpt.com/chatgpt-Example-0123456789.md`

File names use the source, title, and a stable ten-character identifier; the identifier above is illustrative.
The hostname comes from the original item URL, dropping `www.` but keeping other subdomains.
An unusable hostname leaves the original folder unchanged.

Leave an attachment folder empty or enter `.` to save images beside their notes.
Enter `assets` to save them under the root's `assets/` without domain grouping.
All three content types can share an attachment folder; image links update automatically.

Changing folders or the grouping switch does not immediately move every existing note.
The next sync of each item follows the [Obsidian](/docs/en/sync/obsidian/#note-migration-and-conflicts)
or [GitHub](/docs/en/sync/github/#file-migration-and-conflicts) migration rules.
