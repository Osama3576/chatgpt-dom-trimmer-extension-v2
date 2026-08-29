# ChatGPT Response Trimmer v3

A private Chrome extension updated for ChatGPT's paginated conversation loading.

## Current ChatGPT behavior

ChatGPT now loads only a recent page of conversation messages initially. Older messages are fetched later from a `/messages?before=...` endpoint when the user scrolls upward.

## How this version works

- Installs an early MAIN-world fetch hook at `document_start`
- Trims the initial paginated conversation payload to the configured recent user/assistant pairs
- Preserves internal system/tool/reasoning messages that belong to the kept recent suffix
- Marks older history as exhausted so normal scroll-up pagination stops
- Safely empties any older `/messages` page that is still requested
- Uses a lightweight DOM observer only for newly appended live turns
- Does not patch global `JSON.parse`
- Does not send conversation content anywhere

## Expected behavior

With `Keep last assistant replies = 2` and prompt preservation enabled, the visible recent window should remain approximately:

- user
- assistant
- user
- assistant

Older history will not load while the extension is enabled. Disable the extension and reload the chat if you need to browse older history.
