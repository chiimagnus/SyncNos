---
title: SiYuan
description: Sync AI chats, web articles, and videos through the built-in SiYuan API.
---

## Connect

1. Open SiYuan, copy the API token from **Settings → About**, and confirm the kernel URL (local default: `http://127.0.0.1:6806`).
2. In **SyncNos Settings → SiYuan**, enter the URL and token. Save and discover the open notebooks.
3. Select the notebook ID and optionally a parent document ID. Leave the parent empty to write to the notebook root. Save and test the connection.

Use HTTPS for remote kernels. The integration targets the SiYuan v3.8.12 API.

## Sync

Select one or more captured items and choose Sync to SiYuan. Enable auto-sync to queue new captures and content updates.

Local content remains in SyncNos. Stable document IDs prevent duplicate notes; available images and source links are included, and unchanged content is skipped.
A changed, moved, or deleted remote document is reported as a conflict rather than overwritten or deleted. Updates replace the document's child blocks.

## CLI

Configure the API token in the extension, not through the CLI.

```sh
syncnos siyuan config get
syncnos siyuan notebooks list
syncnos siyuan test
syncnos sync 123 --to siyuan
syncnos sync status --provider siyuan
```
