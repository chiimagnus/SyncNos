---
title: Capture AI chats
description: Save AI chats with manual capture, auto-save, or ChatGPT Advanced capture.
---

## Supported platforms

| Platform | Capture |
| --- | --- |
| Claude, Gemini, DeepSeek, Doubao, Kimi, Yuanbao, Poe, Notion AI, z.ai | Manual and auto-save |
| ChatGPT, Google AI Studio, Grok | Manual only |

## Save a conversation

1. Open the conversation.
2. Choose **Fetch AI Chat** in the popup, or use the in-page button, context menu, or a configured shortcut.
3. Check the result in the [local library](/docs/en/library/).

On supported platforms, enable **Settings → General → AI chats → Auto-save AI chats** to save new messages.
To retrieve older history, run a manual capture.

Long chats may not be captured in full, but an incomplete capture will not overwrite
previously saved history. Keep long Grok conversations in the foreground and wait
for the reply to finish before capturing.
Some Notion AI attachment details may be unavailable.

Control remote image caching under **Settings → General → Image caching → Auto-cache AI chat images**.
Disabling it does not prevent text from being saved.
User uploads and AI-generated images readable in the page are also conversation content; tool screenshots are not.
If a ChatGPT upload is missing, keep the original conversation open and capture again.
For remote images, retry using **More → Cache images** in the detail view.

## ChatGPT Advanced capture

Normal capture mainly saves messages available from the current page.
To retrieve older messages, enable **Settings → General → AI chats → Use ChatGPT API**.

You must be signed in to ChatGPT. Shared links and temporary chats are not supported.
Advanced capture tries to retrieve older messages, including available reasoning summaries
and charts. Content ChatGPT does not provide cannot be recovered.

If capture is interrupted, previously saved content remains available. Check your sign-in and retry.
