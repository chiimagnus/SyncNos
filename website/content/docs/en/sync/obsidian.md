---
title: Obsidian
description: Sync content to Obsidian and choose where notes and images are stored.
---

SyncNos uses Obsidian's **Local REST API** plugin to save your captured AI chats, web articles, and video content in a local vault.

## 1. Install the plugin

In Obsidian Desktop, install and enable **Local REST API** under **Settings → Community plugins**.

![Install Obsidian Local REST API](/assets/docs/obsidian/obsidian-install-plugin.png)

## 2. Enable local HTTP

Enable **Non-encrypted / Insecure HTTP server** in the plugin settings. The default address is:

```text
http://127.0.0.1:27123
```

Keep the address on `127.0.0.1` or `localhost`; do not expose it to your LAN.

![Enable the local HTTP server](/assets/docs/obsidian/obsidian-enable-insecure-http.png)

## 3. Connect SyncNos

Copy the plugin **API Key**, then open **SyncNos → Settings → Obsidian**:

- **Base URL**: usually keep the default
- **API Key**: paste the key
- **Auth Header**: keep `Authorization`

Click **Test**. Once it succeeds, use manual sync or enable auto-sync.

![Configure the API key in SyncNos](/assets/docs/obsidian/obsidian-copy-api-key.png)

## Folders

Open **Folders** in Settings and follow [Markdown folders](/docs/en/sync/#markdown-folders)
to configure notes, attachments, and domain grouping.

## Note migration and conflicts

Changing domain grouping moves matching notes within the same note root on the next sync.
Old notes are removed only after the new note is written successfully.
Changing the note root itself does not automatically move notes from the old root.

Changing attachment folders updates image references but does not delete old images automatically.
Keep the note's `syncnos` metadata: sync refuses to overwrite a destination note whose ownership cannot be verified.
Inspect the conflict and choose an unused folder or safely move the conflicting file before retrying.
Managed notes may still be updated; back up manual edits before syncing again.

## Troubleshoot

- `Failed to fetch`: confirm Obsidian, the plugin, and local HTTP are running.
- `401` / `403`: copy the API key again and confirm the Auth Header.
