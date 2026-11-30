---
title: Export & backup
description: Export readable files or create a Backup that SyncNos can restore later.
---

- Need ordinary files: use **Markdown / JSON export**
- Need to restore or migrate SyncNos: use **Backup**
- Need continuous external updates: [use sync](/docs/en/sync/)

## Export

Select items in the local library and export Markdown or JSON. If only one file is produced,
download it directly as `.md` or `.json`. Multiple files, including local image attachments,
are packaged in a ZIP. Missing images do not block text export.

When exporting AI chats as Markdown, use message headings to find content quickly.

## Backup

Open **Settings → Backup** to create a recovery package.

A normal Backup contains recoverable local content and settings but excludes authentication
credentials.

When moving to another device or browser profile, enable **Include private data (for migration)**.
This adds portable sign-in credentials to the Backup; the option is off by default.

A Full Backup is not additionally encrypted by SyncNos. Protect it like a password file.

## Restore

Import merges Backup data into the current local library instead of clearing existing content first.
Settings in the Backup and credentials in a Full Backup may replace current configuration.
After restoring, check your connected accounts and sync destinations. Reconnect if a credential is no longer valid.
