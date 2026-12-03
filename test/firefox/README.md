# Real Firefox E2E (optional)

This is the highest-confidence test for the plugin. It starts a real headless
Firefox with a temporary copy of the extension, connects a real `Bridge`, and
exercises frames, semantic clicks, keyboard defaults, hover/double-click,
upload, evaluate, observe, dialog bridge and full-page screenshot.

```bash
cd packages/dsh-use-firefox
node test/firefox/e2e.mjs
```

Requirements:

- Node 24
- Firefox at `/usr/bin/firefox` (override with `FIREFOX_BIN=/path/to/firefox`)
- `npx --yes web-ext` available (the test downloads it on first use)

It is intentionally not part of `npm test`: it launches a browser and needs a
displayless Firefox/web-ext environment. It creates a temporary extension and
profile, uses a random local bridge port, cleans up its Firefox process, and
removes its temporary directory.
