---
title: SiYuan
description: Sync AI chats, web articles, and videos through the built-in SiYuan API.
---

## Connect

1. Open SiYuan, copy the API token from **Settings → Authentication**, and confirm the kernel URL (local default: `http://127.0.0.1:6806`).
2. In **SyncNos Settings → SiYuan → Authorization**, enter the URL and token. Settings are saved automatically and open notebooks are discovered.
3. Choose a notebook under Destination and optionally enter a parent document ID. Leave it empty to use the notebook root. Test the connection under Account.

Use HTTPS for remote kernels. The integration targets the SiYuan v3.8.12 API.

## Sync

Select one or more captured items and choose Sync to SiYuan. Enable auto-sync to queue new captures and content updates.

SyncNos automatically creates native databases as each content type is first synced:

- **SyncNos-AI Chats** — AI, last activity and source URL.
- **SyncNos-Web Articles** — last activity, URL, author, publication date and comment thread count.
- **SyncNos-Videos** — platform, last activity, URL, author, duration and thumbnail.

Open a database entry to read the original content, including available images and comments. Source metadata is stored in database fields, not added to the document body. Entries are sorted by last activity; filters and other views can be customized in SiYuan.

Local content remains in SyncNos. Repeated syncs reuse the same document and update its database fields. Remote document edits, moves or deletion are reported as conflicts rather than overwritten. SyncNos does not delete remote documents.

## CLI

Configure the API token in the extension, not through the CLI.

```sh
syncnos siyuan config get
syncnos siyuan notebooks list
syncnos siyuan test
syncnos sync 123 --to siyuan
syncnos sync status --provider siyuan
```
