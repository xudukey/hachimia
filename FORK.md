# About This Fork

This is a **modified fork** of [hachimia](https://github.com/Buddy-Further/hachimia) (Apache-2.0).

## What's Different

### OpenAI-Compatible Protocol Bridge

The original hachimia only supports Gemini-protocol endpoints. This fork adds a local protocol bridge that lets you use any OpenAI-compatible endpoint (OpenAI, DeepSeek, Moonshot, SiliconFlow, etc.) through agy.

```
agy → Gemini protocol → openai-bridge.mjs → OpenAI protocol → real endpoint
```

**Files changed:**
- `gateway/gw/openai-bridge.mjs` (new) — Local HTTP server translating Gemini↔OpenAI protocol
- `gateway/gw/providers.mjs` — Added `openai-compatible` preset, bridge config sync, `applyProvider` reads `PROVIDERS_RAW` (fresh value after save)
- `gateway/web/app/09-settings.js` — UI input for OpenAI endpoint URL
- `scripts/build.sh` — Windows build support (classpath separator, zip→Python, native lib path prefix)

### Configuration

In the settings UI, select "OpenAI 兼容端点" and fill in:
- **OpenAI endpoint URL** — e.g. `https://api.siliconflow.cn/v1`, `https://api.openai.com/v1`, `https://api.deepseek.com/v1`
- **API Key** — your provider's key
- **Default model** — e.g. `gpt-4o`, `deepseek-chat`

The bridge runs on the gateway port +1 and translates automatically. No config needed on agy side.

## Credits

- Original project: [Buddy-Further/hachimia](https://github.com/Buddy-Further/hachimia) — Apache-2.0
- Bridge design: local translation layer, no external dependencies