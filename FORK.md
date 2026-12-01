# About This Fork

This is a **modified fork** of [hachimia](https://github.com/Buddy-Further/hachimia) (Apache-2.0).

## What's Different

### OpenAI-Compatible Protocol Bridge

The original hachimia only supports Gemini-protocol endpoints. This fork adds a local protocol bridge that lets you use any OpenAI-compatible endpoint (OpenAI, DeepSeek, Moonshot, SiliconFlow, etc.) through agy.

```
agy → Gemini protocol → openai-bridge.mjs → OpenAI protocol → real endpoint
```

**Files changed:**
- `gateway/gw/openai-bridge.mjs` (new) — Local HTTP server translating Gemini↔OpenAI protocol (models list, generateContent, streamGenerateContent; maps the agy model name to the configured real model)
- `gateway/gw/providers.mjs` — Added `openai-compatible` preset, bridge config sync, `applyProvider` reads `PROVIDERS_RAW` (fresh value after save)
- `gateway/gw/acp.mjs` — Accepts bridged non-`gemini-` model names without error (agy keeps its default Gemini model; the bridge substitutes the real one)
- `gateway/web/app/09-settings.js` — UI input for OpenAI endpoint URL + model fields
- `devkit/devkit.mjs` — `fileURLToPath` fix (cross-platform path resolution)
- `scripts/build.sh` — Windows/git-bash build support (portable `ROOT` via `cygpath`, `;` classpath, zip→Python, native lib path prefix)

### Configuration

In the settings UI, select "OpenAI 兼容端点" and fill in:
- **OpenAI endpoint URL** — e.g. `https://api.siliconflow.cn/v1`, `https://api.openai.com/v1`, `https://api.deepseek.com/v1`
- **API Key** — your provider's key
- **Default model** — e.g. `gpt-4o`, `deepseek-chat`

The bridge runs on the gateway port +1 and translates automatically. No config needed on agy side.

### Tool calls and form-based testing

- `openai-bridge.mjs`: translates Gemini `functionCall`/`functionResponse` ↔ OpenAI `tool_calls` / `role: "tool"` messages
  (deterministic call ids from name+args; streaming `tool_calls` fragments accumulated into complete
  `functionCall` parts; the final stream marker is always emitted so agy sees a finishReason
  even when the response is tool-only). Also maps Gemini `tools[].functionDeclarations` → OpenAI `tools`.
- `providers.mjs` `/api/providers/test` accepts form preview values (`openaiBaseUrl` / `previewKey` / `defaultModel`):
  tests the typed config directly against the real OpenAI endpoint without saving first.
- Settings UI: the Test button on the OpenAI-compatible card validates what you typed
  (endpoint URL required, inline ✓/✗ result) — no more "fill address, save, come back, fill the rest" flow.

## Branding and update source

- Distributed as **hachima infinity** (display name, README, in-app title). The
  applicationId stays `ha.chi.mia` for upgrade-path / on-device-path
  compatibility. Apache-2.0 covers code; the name/logo of upstream are not used,
  and this fork is not affiliated with or endorsed by upstream or Google LLC.
- The in-app **auto-updater points at this fork** (`xudukey/hachimia`) and pins
  this fork's release certificate
  (`98110729df0437109826d6f36126e368c1467b356f8525e9f1e0d7f0a2d13c15`).
- Upstream **devkit/toolchain downloads keep their original pinned URLs**, so the
  toolchain installer still works; only the app-update channel is redirected.

## Credits

- Original project: [Buddy-Further/hachimia](https://github.com/Buddy-Further/hachimia) — Apache-2.0
- Bridge design: local translation layer, no external dependencies