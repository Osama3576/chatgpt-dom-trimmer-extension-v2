# ChatGPT Response Trimmer

A Chrome extension for private use that tries to reduce lag in very long ChatGPT conversations by trimming conversation data **before** the page renders it.

## How it works

- Injects a page-level hook at `document_start`
- Intercepts likely ChatGPT conversation responses
- Trims payloads to the last **N assistant replies** before the page consumes them
- Optionally keeps the matching user prompts
- Uses a small badge to confirm when the hook is active or when trimming happens

## Important notes

- This version is designed for chats opened **after** the hook is already active.
- If you change settings in the popup, reload the current chat so the new settings apply from the beginning.
- ChatGPT can change its internal request and response format at any time. If that happens, the request detection or payload trimming logic may need another update.
- This extension does not send chat content to any external server.

## Files

- `manifest.json`
- `content.js`
- `page-hook.js`
- `popup.html`
- `popup.css`
- `popup.js`
