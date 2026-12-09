---
title: Feishu
description: Use your own Feishu app to sync AI chats, web articles, and video scripts to Feishu cloud documents.
---

SyncNos uses your own Feishu app to save content to your Feishu cloud documents.
We recommend entering your App ID and App Secret and leaving the proxy address empty. Follow the four steps below without deploying a server.
If you already have an app for SyncNos, reuse it instead of creating another one.

## 1. Create a Feishu app

1. Open the [Feishu Open Platform developer console](https://open.feishu.cn/app) and sign in to the Feishu account you want to sync to.
2. Choose **Create enterprise self-built app** (创建企业自建应用), enter a name such as `SyncNos` and a description, select an icon, and create the app.
   If you already have an app, open it instead.
3. In the sidebar, open **Credentials & Basic Information** (凭证与基础信息).
   Find the **App ID** (the application identifier starting with `cli_`) and **App Secret** (the application credential).
   You will copy both into SyncNos later.

Treat the App Secret like a password. Do not share it, post screenshots of it, or send it to other people.

## 2. Configure permissions and the redirect URL

### Grant user identity permissions

SyncNos creates and updates documents on behalf of your Feishu account. All four permissions below must be
**user identity permissions (user_access_token)**, not just app identity permissions with the same names.

Open **Permissions** (权限管理), choose **Grant permissions** (开通权限), switch to user identity permissions,
and search for and select the following permission identifiers:

| Permission | Purpose |
| --- | --- |
| `docx:document` | Create and edit cloud documents |
| `docx:document.block:convert` | Convert text into document blocks |
| `drive:drive` | Find and create sync folders in your cloud space |
| `offline_access` | Continue accessing authorized data so SyncNos can renew authorization without frequent reconnection |

Alternatively, open **权限管理 → 批量处理 → 批量导入/导出权限 → 导入** (Permissions → Batch operations → Batch import/export → Import).
Paste the following JSON, then confirm the new permissions (**下一步，确认新增权限 → 申请开通**).
This adds permissions without removing existing ones.

```json
{
  "scopes": {
    "tenant": [],
    "user": ["docx:document", "docx:document.block:convert", "drive:drive", "offline_access"]
  }
}
```

Return to the permission list and confirm that all four are granted under user identity.

### Set the redirect URL

Open **Security Settings** (安全设置), find **Redirect URL** (重定向 URL), and add and save this complete address, including the trailing `/`:

```text
https://chiimagnus.github.io/SyncNos/syncnos-oauth/callback/
```

Feishu returns to this address after authorization. It is not a proxy address; do not put it in **Proxy URL (Worker)** in SyncNos.

### Publish the app

Open **Version Management & Release** (版本管理与发布). If changes are unpublished, create and submit a new version,
then follow the console's review and release instructions.
Confirm that the app is enabled and all changes are published before connecting in SyncNos.
If your organization requires administrator approval, wait for the administrator to approve the release.

## 3. Connect Feishu in SyncNos

Open **Settings → Feishu**, turn on **Sync to Feishu**, and leave **Auto sync** off for now.
If you are switching apps or connection methods, click **Disconnect** under **Account** first.
Under **Authorization**, fill in these fields:

| Field in SyncNos | What to enter |
| --- | --- |
| **App ID (Client ID)** | App ID from Feishu's Credentials & Basic Information page |
| **App Secret (Client Secret)** | App Secret from the same app |
| **Proxy URL (Worker)** | Leave empty; clear any existing address |

Press Enter or move focus away to save. Under **Account**, click **Connect** and complete authorization in the Feishu page that opens.
Return to SyncNos and confirm that the account shows **Connected**.

This is a direct connection: SyncNos stores the app secret locally in your browser and requests and renews authorization credentials directly with Feishu.
No extra service needs to be deployed. Keep the secret and any [backup](/docs/en/export-backup/#backup) containing credentials private.

## 4. Choose folders and sync

Under **Settings → Feishu → Folders**, keep the default names or enter your preferred folder paths:

| Field in SyncNos | Default folder |
| --- | --- |
| **AI Chats Folder** | `SyncNos-AIChats` |
| **Web Clipper Folder** | `SyncNos-WebArticles` |
| **Video Scripts Folder** | `SyncNos-Videos` |

Paths are relative to your Feishu cloud space root. Nested paths such as `Notes/AI` are supported.
Missing folders are created on the first sync. Press Enter or move focus away to save.
Changing a folder setting does not automatically move previously synced documents.

Return to the SyncNos content list, select an item, and choose **Sync to → Feishu** (or just **Feishu** if it is the only sync destination).
After syncing, open the corresponding folder in Feishu cloud documents and check that the document title and body are correct.
Enable **Auto sync** only after manual sync works.

Syncing the same item again updates its cloud document. Preserve any changes you made manually in Feishu before syncing again.

## Advanced: use an authorization proxy (optional)

A direct connection is sufficient for most users. An authorization proxy is useful if you want to keep the App Secret on a server you control instead of in your browser.
It is not a VPN or system network proxy. It requests and renews authorization credentials with Feishu; SyncNos still sends document content directly to Feishu.

You can deploy the repository's [Cloudflare Worker](https://github.com/chiimagnus/SyncNos/tree/main/cloudflare-workers/syncnos-feishu-oauth).
Set its `FEISHU_CLIENT_ID` to your own App ID and store `FEISHU_CLIENT_SECRET` as a Worker Secret, not in public configuration or source code.
After deployment, click **Disconnect** if SyncNos is already connected.
Use the same App ID under **Authorization** in SyncNos, clear **App Secret (Client Secret)** (click **Reset** if a secret is saved),
and enter the Worker's HTTPS address followed by `/feishu/oauth/exchange` in **Proxy URL (Worker)**. Then reconnect.
Only use an authorization proxy you control or trust.

## Troubleshoot

- **Missing refresh token (`refresh token missing`)**: verify that `offline_access` is granted under user identity,
  publish the app changes, and update SyncNos. If the account still shows Connected, click **Disconnect**, then **Connect**. There is no need to reset the Feishu app secret.
- **Authorization expired or was revoked**: click **Connect** to authorize again. Disconnecting does not delete local content or synced documents.
- **Connection fails**: check that the App ID and App Secret or proxy belong to the same app, the redirect URL matches exactly, and the app is published.
- **Connected but sync fails (`401` / `403` or cloud space permission errors)**: check all four user identity permissions and access to the destination folder,
  authorize again, and retry sync.

A sync failure does not delete local content.
