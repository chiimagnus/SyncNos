---
title: Troubleshooting & FAQ
description: Find help when capture, sync, or shortcuts do not work.
---

## Capture is incomplete

- **AI chat history is missing**: open the conversation and capture it manually. Auto-save
  does not backfill old messages. See [Capture AI chats](/docs/en/capture-ai-chats/).
- **Auto-save did not run**: confirm the platform supports it and check **Settings → General → AI chats → Auto-save AI chats**.
- **ChatGPT Advanced capture fails**: make sure you are signed in and are not viewing a shared link
  or temporary chat, then retry.
- **Images are missing**: retry remote images with **More → Cache images** in the detail view.
  For missing uploads, see [Capture AI chats](/docs/en/capture-ai-chats/).
- **Video subtitles are missing**: check whether subtitles are enabled in the player.
  See [Capture videos](/docs/en/capture-videos/).

## A shortcut does not work

See [Keyboard shortcuts](/docs/en/shortcuts/) to check whether the action is available and
whether keys conflict. Browser shortcuts for saving pages and similar actions are configured
in your browser's extension shortcut settings.

## Sync fails

Check the destination connection and permissions, then retry. Local content will not be deleted.
See [Sync](/docs/en/sync/) for setup instructions.
If Notion authorization fails or a destination page is missing, see [Notion](/docs/en/sync/notion/).
If Feishu reports a missing refresh token, authorization failure, or cloud space permission error, see [Feishu troubleshooting](/docs/en/sync/feishu/#troubleshoot).
For file path conflicts, see [Obsidian](/docs/en/sync/obsidian/#note-migration-and-conflicts)
or [GitHub](/docs/en/sync/github/#file-migration-and-conflicts).

## Updates and feedback

- [GitHub Releases](https://github.com/chiimagnus/SyncNos/releases)
- [GitHub Issues](https://github.com/chiimagnus/SyncNos/issues)
