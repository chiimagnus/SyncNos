---
title: GitHub
description: Sync SyncNos content as Markdown into a GitHub repository.
---

## Connect

1. Open **SyncNos → Settings → GitHub**.
2. Click **Connect** and finish authorization.
3. Install the SyncNos GitHub App for the account or repositories you want to use when prompted.
4. Choose a repository and branch.
5. Click **Test**.

If an empty repository is not initialized yet, use **Initialize repository** first.

## Output folders

Like Obsidian, GitHub lets you configure separate note and attachment folders for AI chats, web clips,
and video transcripts. The default note folders are `AIChats`, `WebArticles`, and `VideosScripts`.
Leave an attachment folder empty or enter `.` to save images beside the note.

Paths are relative to the repository root and may be nested. For example, use `Notes/AIChats` for notes
and `SyncNos-Assets` for attachments. Set the same attachment folder for all three content types to share it.
Image links use relative paths automatically. The next sync of an item migrates its recorded managed files
within the same repository and branch, including images in the previous `.assets` layout. Local mappings
advance only after a successful commit; saving settings does not immediately migrate the entire repository.

Enable **Group by domain** (off by default) to save notes such as `AI/chatgpt.com/example.md`.
The source hostname keeps meaningful subdomains but drops `www.`; unusable hostnames leave the original folder unchanged.
Attachments beside notes follow them, while custom attachment folders stay unchanged.
Changing the switch migrates managed files on the next sync of each item.
If a new path already contains different content, migration stops and keeps the original files and mapping.

## Sync and disconnect

Once connected, run manual sync or enable auto-sync. SyncNos writes Markdown and attachments
to the selected repository and branch.

**Disconnect** removes only the SyncNos connection. Revoke GitHub authorization or uninstall
the App from GitHub itself.

## Troubleshoot

- Repository missing: check the GitHub App's repository access and refresh the list.
- No write access: confirm both the App and current account can write to the repository.
- Branch missing: choose an existing or default branch.

Sync failures do not delete local content.
