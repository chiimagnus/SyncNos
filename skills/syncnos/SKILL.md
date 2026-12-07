---
name: syncnos
description: Use SyncNos CLI to capture, search, manage, cite, sync, and export saved AI conversations, web articles, and video subtitles, or back up and restore the library.
---

# SyncNos

Use the selected `syncnos --help` for discovery; read advertised command-specific
help and `capabilities` for exact behavior. Do not maintain another command manual.
Do not probe unadvertised help flags on older versions.

- Keep the extension as the source of truth. Do not bypass the CLI by reading or
  writing IndexedDB, private storage, browser profiles, or raw runtime messages.
- Select the intended online browser instance. Use returned identities and opaque
  cursors; never guess a target on ambiguity or persist a new default unless requested.
- Interpret JSON errors and final business results. Use `doctor` for connection
  problems and follow its diagnosis; candidate reasons are not proof. Repair
  owned registration only within authorization, then verify actual reachability.
- Use the browser Skill only for actual browser context: exact page selection,
  Local CLI Integration permission gestures, provider approval, manual Notion
  token entry by the user, or requested composer insertion. Do not fabricate
  locators or bypass permission prompts. See the
  [CLI setup guide](https://chiimagnus.github.io/SyncNos/docs/en/cli/) if needed.
- Verify collection content, subtitles, mutations, file exports and sync outcomes
  independently of command success. Inspect uncertain or partial outcomes before
  retrying; preserve existing credentials, user data and unrelated instances.
