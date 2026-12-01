---
"@uraiai/chat-widget-core": minor
"@uraiai/chat-widget-react": minor
"@uraiai/chat-widget-vue": minor
"@uraiai/chat-widget-svelte": minor
---

Client tools: `context` sends what the user is looking at (the open page, the selection) with each message, awaited at send time and skipped when slow, failing or over 4 KB. An `approve` function can now return `"inline"` to show the chat's own approval card for just that call.
