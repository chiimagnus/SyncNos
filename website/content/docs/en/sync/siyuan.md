---
title: SiYuan
description: Sync AI chats, web articles, and videos through the built-in SiYuan API.
---

## Connect

1. Open SiYuan, copy the API token from **Settings → Authentication**, and confirm the kernel URL (local default: `http://127.0.0.1:6806`).
2. In **SyncNos Settings → SiYuan → Authorization**, enter the URL and token. Settings are saved automatically and open notebooks are discovered.
3. Search for a notebook or document under Destination and select it as the save location. Choose the content organization (Database by default). Test the connection under Account.

Use HTTPS for remote kernels. The integration targets the SiYuan v3.8.12 API.

## Sync

Select one or more captured items and choose Sync to SiYuan. Enable auto-sync to queue new captures and content updates.

In Database mode, SyncNos automatically creates native databases as each content type is first synced:

- **SyncNos-AI Chats** — AI, last activity and source URL.
- **SyncNos-Web Articles** — last activity, URL, author, publication date and comment thread count.
- **SyncNos-Videos** — platform, last activity, URL, author, duration and thumbnail.

Open a database entry to read the original content, including available images and comments. Source metadata is stored in database fields, not added to the document body. Entries are sorted by last activity; filters and other views can be customized in SiYuan.

Documents mode creates regular documents at the selected location and stores source metadata in document properties. Changing the organization applies to new syncs; previously synced documents retain their location.

Sync is one-way. Local content updates replace the synced document body while preserving user-added document properties. Unchanged local content does not rewrite the body. Deleted synced documents are recreated on the next sync. Open a synced document directly from the item details menu.

## CLI

Configure the API token in the extension, not through the CLI.

```sh
syncnos siyuan config get
syncnos siyuan docs search Research
syncnos siyuan config set mode database
syncnos siyuan test
syncnos sync 123 --to siyuan
syncnos sync status --provider siyuan
```
