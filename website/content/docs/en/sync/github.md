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

## Folders

Open **Folders** in Settings and follow [Markdown folders](/docs/en/sync/#markdown-folders)
to configure notes, attachments, and domain grouping.

## File migration and conflicts

Within the same repository and branch, the next sync moves recorded managed notes and attachments,
including images in the previous `.assets` layout. Local sync records advance only after a successful commit.
Files in another repository or branch are not moved or deleted automatically.

If a new path already contains different content or conflicts with a directory, sync refuses the commit
and preserves the old files. Inspect the conflict and choose an unused folder or safely move the conflicting file before retrying.
Previously managed files can still be updated; back up manual edits before syncing again.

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
