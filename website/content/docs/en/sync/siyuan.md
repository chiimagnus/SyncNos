---
title: SiYuan
description: Sync content to SiYuan and search to choose a notebook or parent document.
---

SyncNos connects directly to SiYuan's kernel HTTP API to write captured AI chats, web articles, and video content into your SiYuan workspace.

## 1. Copy your API Token

In SiYuan, open **Settings → About → API Token** and copy your **API Token**.

## 2. Connect SyncNos

Open **SyncNos → Settings → SiYuan**:

- **Base URL**: keep the default `http://127.0.0.1:6806` for a local desktop instance
- **API Token**: paste your token

Click **Test**. Once connected, SyncNos loads available save locations automatically.

## 3. Search and choose a save location

Under **Destination → Save location**, type a keyword to search open notebooks and documents, then click an item to select it:

- Choosing `Notebook /` creates new documents at the root of that notebook
- Choosing a document path (for example `Notebook/Clips/Reading`) creates new documents under that parent document

If you want separate folders for AI chats, articles, and videos, create sub-documents in SiYuan and move synced documents wherever you prefer.

## Re-sync behavior and block references

SyncNos tracks synced documents by document custom attributes:

- **First sync**: creates a new document under your selected save location and uploads referenced images to `assets/syncnos/`.
- **Subsequent syncs**: finds the existing document by attribute and updates it in place **without moving or renaming it**, preserving its document ID, backlinks/block references, and any custom attributes, aliases, or bookmarks on the document.
- **Body replacement**: re-syncing replaces the document's body content. Keep your own handwritten notes in separate documents that link to the synced document rather than editing the synced body directly.
- **Changing save location**: affects newly created documents only and does not move previously synced documents. If you delete a synced document in SiYuan, the next sync recreates it under the current save location.

## Troubleshoot

- `Failed to fetch` / connection error: make sure SiYuan is running and the Base URL port (default `6806`) matches your instance.
- Authorization error: copy the API Token from SiYuan **Settings → About** again, save it, and click **Test**.
- Missing notebook in search results: open the notebook in SiYuan first (closed notebooks are excluded).
