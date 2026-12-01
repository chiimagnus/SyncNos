---
name: syncnos
description: "Use the syncnos CLI to capture, search, and manage AI conversations (such as ChatGPT, Claude, and Gemini), web articles, and YouTube/Bilibili video subtitles and page metadata; add comments, create citations, sync to Notion, Obsidian, Feishu, GitHub, or SiYuan, export Markdown/JSON, and back up or restore the local library."
---

# SyncNos

Use `syncnos` as the normal operational entry point. The Extension/IndexedDB remains the business source of truth; do not read or write IndexedDB, runtime messages, browser profiles, or private storage instead of using the CLI.

## Workflow

1. When command syntax or capability boundaries are uncertain, run `syncnos --help` / `syncnos capabilities`. Treat current CLI output as authoritative instead of maintaining a command copy in this Skill.
2. On operational failure, branch on the CLI JSON `error.code`. For install, uninstall, `doctor`, or `extension_unreachable` / `native_host_*` / `browser_not_found` / `package_invalid` failures, read `references/installation.md` and continue diagnosis/remediation instead of stopping at `doctor` candidate reasons.
3. When the task needs a webpage selection, provider authentication in the browser (including Notion manual connection), a Local CLI Integration permission gesture, or the real active tab/composer, read `references/browser-required.md` and use the existing browser Skill.
4. Treat CLI JSON, stable error codes, and the final business state as authoritative. If a mutation outcome is uncertain, read back through the CLI before retrying.

## Runtime boundaries

- Normal business commands require at least one online browser instance with Local CLI Integration enabled; `install` / `uninstall` / `doctor` do not require an online instance.
- Instance selection order is explicit `--instance` > online preferred instance > only online instance > `instance_ambiguous`. On ambiguity, inspect `syncnos instances`; do not guess by recency. Set a default only when the user wants a persistent default.
- On `extension_unreachable`, run `doctor` first. Its candidate reasons are hypotheses, not confirmed causes; when `doctor` identifies a SyncNos-owned repairable installation/registration issue and the current task authorizes repair, perform the formal repair and read back the result instead of handing the diagnosis to the user.

## Key operations

- `capture` uses the active tab in the last-focused browser window. If the target URL is known, prefer `capture --url <open-page-url>` to select that tab explicitly; zero or multiple matches fail without saving. Do not reimplement collector logic. A failed ChatGPT Advanced capture may have saved earlier pages: check the local item before retrying, and do not assume the operation rolled back.
- Root/reply/delete comments use the CLI. Root/reply text may contain Markdown and `$...$` / `$$...$$` math source; Markdown image syntax is not a comment attachment mechanism. CLI-created root comments and replies are authored as `<About You name>' CLI`, or `CLI` when no name is configured; there is no caller-supplied author override. Selection-anchored comments follow the browser-required flow; never fabricate a locator.
- For video capture, check `subtitleStatus`: a saved item does not prove subtitles were retrieved. Do not change the player's selected track unless requested.
- Run `settings schema` before changing settings and only operate on public keys.
- Use CLI-exposed interfaces for provider auth/config, except the flows in `references/browser-required.md`; do not read underlying credentials directly.
  Changing GitHub or Obsidian folders can move managed notes on the next sync; confirm the requested destination before syncing.
- When the user asks to sync and confirm completion, keep the default wait semantics. Use `--no-wait` only when asynchronous behavior is explicitly needed. `sync_wait_timeout` does not mean the remote job was cancelled.
- `get`, `open`, and `link` accept a numeric ID or SyncNos link. `get` on a message link returns the full conversation plus `targetMessage`.
  `open` still resolves source or sync targets (add `--launch` only when requested); `link` creates a local citation.
