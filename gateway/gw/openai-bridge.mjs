// ─────────────────────────────────────────────────────────────────────
//  openai-bridge.mjs —— 本地 Gemini↔OpenAI 协议翻译桥
//
//  @license-header Original: Apache-2.0 hachimia by Buddy-Further (github.com/Buddy-Further/hachimia)
//  @modified 2026-12-02: New file added by fork.
//    Local HTTP server that receives Gemini-protocol requests from agy,
//    translates them to OpenAI protocol, forwards to real endpoint.
//    Routes: GET /v1beta/models, POST /v1beta/models/:id:generateContent,
//    POST /v1beta/models/:id:streamGenerateContent
//    Auth: x-goog-api-key → Authorization: Bearer ***
//    Guards: 503 if upstream not configured; updateConfig ignores empty values.
//    Tool calls: Gemini functionCall/functionResponse ↔ OpenAI tool_calls / role:tool
//    (streaming tool_calls fragments are accumulated and emitted as complete
//    functionCall parts in the final marker).
//
//  agy 只认 Gemini 协议，本桥在本地监听一个端口，
//  接收 agy 发来的 Gemini 协议请求，翻译成 OpenAI 协议转发到真实端点。
//
//  路由：
//    GET  /v1beta/models                         → 转发 OpenAI GET /v1/models
//    POST /v1beta/models/:id:generateContent      → 转发 OpenAI POST /v1/chat/completions
//    POST /v1beta/models/:id:streamGenerateContent → 转发 OpenAI POST /v1/chat/completions (stream)
//
//  认证：agy 发 x-goog-api-key 头，桥换成 Authorization: Bearer 转发
// ─────────────────────────────────────────────────────────────────────
import crypto from "node:crypto";
import http from "node:http";

let cfg = { baseUrl: "", apiKey: "", defaultModel: "" };
let server = null;
let port = 0;

export function startOpenAIBridge(listenPort) {
  if (server) return { url: `http://127.0.0.1:${port}`, updateConfig, stop };

  server = http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Bridge error: ${e.message}` } }));
      }
    }
  });

  server.on("error", (e) => {
    // 端口被占就试下一个
    if (e.code === "EADDRINUSE" && listenPort < 65535) {
      startOpenAIBridge(listenPort + 1);
    } else {
      console.error(`[openai-bridge] 监听失败: ${e.message}`);
    }
  });

  port = listenPort;
  server.listen(port, "127.0.0.1");
  return { url: `http://127.0.0.1:${port}`, updateConfig, stop };
}

export function updateConfig(newCfg) {
  // 空值不覆盖已有配置：用户还没填 OpenAI 端点地址时，不要把桥的上游清空
  if (newCfg.baseUrl && newCfg.baseUrl !== cfg.baseUrl) cfg.baseUrl = newCfg.baseUrl;
  if (newCfg.apiKey) cfg.apiKey = newCfg.apiKey;
  if (newCfg.defaultModel !== undefined && newCfg.defaultModel !== null) cfg.defaultModel = newCfg.defaultModel;
}
export const updateBridgeConfig = updateConfig;

function stop() {
  if (server) { server.close(); server = null; }
}

// ── 请求处理 ──────────────────────────────────────────────────────────

async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");

  // 桥的上游端点未配置：用户还没填 OpenAI 兼容端点的地址
  if (!cfg.baseUrl) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Bridge upstream not configured: set OpenAI-compatible endpoint URL in settings" } }));
    return;
  }

  // GET /v1beta/models → 转发 OpenAI GET /v1/models
  if (req.method === "GET" && url.pathname === "/v1beta/models") {
    return forwardGetModels(req, res);
  }

  // POST /v1beta/models/:id:generateContent（流式或非流式）
  const m = url.pathname.match(/^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/);
  if (req.method === "POST" && m) {
    const modelId = decodeURIComponent(m[1]);
    const isStream = m[2] === "streamGenerateContent";
    return forwardGenerateContent(req, res, modelId, isStream);
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "Not found" } }));
}

// ── GET /v1beta/models ─────────────────────────────────────────────────

async function forwardGetModels(req, res) {
  const upstreamUrl = `${cfg.baseUrl}/models`;
  const headers = { ...buildHeaders() };

  const r = await fetch(upstreamUrl, { headers, signal: AbortSignal.timeout(15000) });
  const text = await r.text();

  if (!r.ok) {
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(text);
    return;
  }

  // OpenAI /v1/models → Gemini /v1beta/models 格式
  let j;
  try { j = JSON.parse(text); } catch {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(text);
    return;
  }

  const models = (j.data || j.models || []).map((m) => ({
    name: m.id || m.name || "",
    displayName: m.id || m.name || "",
    description: m.description || "",
    inputTokenLimit: m.context_length || m.context_window || 0,
    supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
  }));

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ models }));
}

// ── POST /v1beta/models/:id:generateContent ────────────────────────────

async function forwardGenerateContent(req, res, modelId, isStream) {
  try {
    const body = await readBody(req);
    const openaiReq = geminiToOpenAI(body, modelId, isStream);
    const upstreamUrl = `${cfg.baseUrl}/chat/completions`;

    if (isStream) {
      return forwardStream(res, upstreamUrl, openaiReq);
    }

    // 非流式
    const r = await fetch(upstreamUrl, {
      method: "POST",
      headers: { ...buildHeaders(), "content-type": "application/json" },
      body: JSON.stringify(openaiReq),
      signal: AbortSignal.timeout(120000),
    });

    const text = await r.text();

    if (!r.ok) {
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(text);
      return;
    }

    // OpenAI 响应 → Gemini 响应翻译
    let j;
    try { j = JSON.parse(text); } catch {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(text);
      return;
    }

    const geminiResp = openAIToGemini(j);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(geminiResp));
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: e.message } }));
    }
  }
}

// ── 流式转发 ──────────────────────────────────────────────────────────

async function forwardStream(res, upstreamUrl, openaiReq) {
  openaiReq.stream = true;
  openaiReq.stream_options = { include_usage: true };

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });

  const r = await fetch(upstreamUrl, {
    method: "POST",
    headers: { ...buildHeaders(), "content-type": "application/json" },
    body: JSON.stringify(openaiReq),
    signal: AbortSignal.timeout(300000),
  });

  if (!r.ok || !r.body) {
    const text = await r.text().catch(() => "");
    res.write(`data: ${JSON.stringify({ error: { message: `Upstream ${r.status}: ${text.slice(0, 200)}` } })}\n\n`);
    res.end();
    return;
  }

  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let finishReason = "STOP";
  let usage = null;
  let toolCalls = [];   // OpenAI 流式 tool_calls 碎片（按 index 累积，流结束才拼成完整 functionCall）

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;

        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }

        // 收集完整文本
        const delta = chunk.choices?.[0]?.delta?.content || "";
        if (delta) fullText += delta;

        // tool_calls 碎片按 index 累积：Gemini 只要完整的 functionCall，半截参数不能发
        for (const tc of chunk.choices?.[0]?.delta?.tool_calls || []) {
          const k = tc.index ?? 0;
          const slot = toolCalls[k] || (toolCalls[k] = { id: "", name: "", args: "" });
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name = tc.function.name;
          if (tc.function?.arguments) slot.args += tc.function.arguments;
        }

        if (chunk.choices?.[0]?.finish_reason) {
          finishReason = mapFinishReason(chunk.choices[0].finish_reason);
        }

        if (chunk.usage) usage = chunk.usage;

        // 转成 Gemini SSE 格式
        const geminiChunk = {
          candidates: [{
            content: {
              parts: delta ? [{ text: delta }] : [],
              role: "model",
            },
            finishReason: chunk.choices?.[0]?.finish_reason ? mapFinishReason(chunk.choices[0].finish_reason) : null,
            index: 0,
          }],
          usageMetadata: usage ? {
            promptTokenCount: usage.prompt_tokens || 0,
            candidatesTokenCount: usage.completion_tokens || 0,
            totalTokenCount: usage.total_tokens || 0,
          } : undefined,
        };

        res.write(`data: ${JSON.stringify(geminiChunk)}\n\n`);
      }
    }

    // 发送结束标记（无条件发出：纯工具调用响应没有文本，不发结束块 agy 会一直等流结束）
    const finParts = [];
    if (fullText) finParts.push({ text: fullText });
    for (const tc of toolCalls) {
      let args = {};
      if (tc.args) { try { args = JSON.parse(tc.args); } catch { args = {}; } }
      finParts.push({ functionCall: { name: tc.name || "", args } });
    }
    res.write(`data: ${JSON.stringify({
      candidates: [{
        content: { parts: finParts, role: "model" },
        finishReason: finishReason,
        index: 0,
      }],
      usageMetadata: usage ? {
        promptTokenCount: usage.prompt_tokens || 0,
        candidatesTokenCount: usage.completion_tokens || 0,
        totalTokenCount: usage.total_tokens || 0,
      } : undefined,
    })}\n\n`);

    res.end();
  } catch (e) {
    res.write(`data: ${JSON.stringify({ error: { message: e.message } })}\n\n`);
    res.end();
  }
}

// ── 翻译函数 ──────────────────────────────────────────────────────────

function geminiToOpenAI(geminiReq, modelId, isStream) {
  const messages = [];

  // Gemini contents → OpenAI messages（含 functionCall / functionResponse 工具往返翻译）
  // Gemini 的 functionResponse 只有 name、没有 call id：靠名字与未消费的 assistant tool_calls 匹配
  const openCalls = [];
  const matchToolId = (name) => {
    for (let i = openCalls.length - 1; i >= 0; i--) {
      if (openCalls[i].name === name) return openCalls.splice(i, 1)[0].id;
    }
    return genToolCallId(name, null);
  };

  for (const c of Array.isArray(geminiReq.contents) ? geminiReq.contents : []) {
    if (!c || typeof c !== "object") continue;
    const parts = Array.isArray(c.parts) ? c.parts : [];
    const text = parts.filter((p) => p && typeof p.text === "string" && p.text).map((p) => p.text).join("");
    const calls = parts.filter((p) => p && p.functionCall).map((p) => p.functionCall);
    const responses = parts.filter((p) => p && p.functionResponse).map((p) => p.functionResponse);

    if (c.role === "model") {
      const toolCalls = calls.map((fc, i) => {
        const id = genToolCallId(fc.name || `f${i}`, fc.args);
        openCalls.push({ id, name: fc.name || "" });
        let args;
        try { args = fc.args && typeof fc.args === "object" ? fc.args : {}; } catch { args = {}; }
        return { id, type: "function", function: { name: fc.name || "", arguments: JSON.stringify(args) } };
      });
      if (!toolCalls.length && !text) continue;
      const msg = { role: "assistant", content: text || null };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      if (text) messages.push({ role: "user", content: text });
      for (const fr of responses) {
        let resp = fr.response;
        if (typeof resp !== "string") {
          try { resp = JSON.stringify(resp ?? {}); } catch { resp = String(resp ?? ""); }
        }
        messages.push({ role: "tool", tool_call_id: matchToolId(fr.name || ""), content: resp });
      }
    }
  }

  // systemInstruction → system message
  if (geminiReq.systemInstruction) {
    const sysText = extractText(geminiReq.systemInstruction);
    if (sysText) {
      messages.unshift({ role: "system", content: sysText });
    }
  }

  const genConfig = geminiReq.generationConfig || {};
  // agy 只认它内置的 Gemini 模型名，桥负责把模型名映射成用户配置的真实 OpenAI 模型。
  // 配了 defaultModel 就用它；没配才退回 agy 传来的名字（纯 OpenAI 透传场景）。
  const openaiReq = {
    model: cfg.defaultModel || modelId,
    messages,
  };

  if (genConfig.maxOutputTokens) openaiReq.max_tokens = genConfig.maxOutputTokens;
  if (genConfig.temperature != null) openaiReq.temperature = genConfig.temperature;
  if (genConfig.topP != null) openaiReq.top_p = genConfig.topP;
  if (genConfig.topK != null) openaiReq.top_k = genConfig.topK;
  if (genConfig.stopSequences) openaiReq.stop = genConfig.stopSequences;

  // tools：Gemini functionDeclarations → OpenAI tools（工具定义也要翻译，模型才知道能调什么）
  const tools = [];
  for (const t of Array.isArray(geminiReq.tools) ? geminiReq.tools : []) {
    for (const f of Array.isArray(t && t.functionDeclarations) ? t.functionDeclarations : []) {
      tools.push({
        type: "function",
        function: {
          name: f.name || "",
          description: f.description || "",
          parameters: f.parameters && typeof f.parameters === "object" ? f.parameters : { type: "object", properties: {} },
        },
      });
    }
  }
  if (tools.length) openaiReq.tools = tools;

  return openaiReq;
}

// 工具调用的稳定 id：Gemini 没有 call id，由 name+args 哈希生成（同一调用在下一轮 functionResponse 里可复现）
function genToolCallId(name, args) {
  const h = crypto.createHash("sha1").update(`${name}|${JSON.stringify(args ?? {})}`).digest("hex");
  return `call_${h.slice(0, 10)}`;
}

function openAIToGemini(openaiResp) {
  const choice = openaiResp.choices?.[0];
  const msg = choice?.message || {};
  // OpenAI 的 tool_calls → Gemini functionCall parts（模型发起工具调用时走这里）
  const parts = [];
  if (typeof msg.content === "string" && msg.content) parts.push({ text: msg.content });
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    let args = {};
    if (tc?.function?.arguments) {
      try { args = JSON.parse(tc.function.arguments); } catch { args = {}; }
    }
    parts.push({ functionCall: { name: tc?.function?.name || "", args } });
  }

  const candidates = [{
    content: {
      parts: parts.length ? parts : [],
      role: "model",
    },
    finishReason: choice?.finish_reason ? mapFinishReason(choice.finish_reason) : "STOP",
    index: 0,
  }];

  const u = openaiResp.usage;
  const usageMeta = u ? {
    promptTokenCount: u.prompt_tokens || 0,
    candidatesTokenCount: u.completion_tokens || 0,
    totalTokenCount: u.total_tokens || 0,
  } : undefined;

  return { candidates, usageMetadata: usageMeta };
}

function mapFinishReason(reason) {
  const map = {
    stop: "STOP",
    length: "MAX_TOKENS",
    tool_calls: "STOP",
    function_call: "STOP",
    content_filter: "SAFETY",
  };
  return map[reason] || "STOP";
}

function extractText(part) {
  if (!part) return "";
  if (typeof part === "string") return part;
  if (Array.isArray(part.parts)) {
    return part.parts.map((p) => p.text || "").join("");
  }
  if (part.text) return part.text;
  return "";
}

function buildHeaders() {
  const headers = { "content-type": "application/json" };
  if (cfg.apiKey) {
    headers["Authorization"] = `Bearer ${cfg.apiKey}`;
  }
  return headers;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

// 只给测试用：翻译函数导出（gateway/tests/openai-bridge.test.mjs）
export const _bridgeTest = { geminiToOpenAI, openAIToGemini, mapFinishReason };
export const stopOpenAIBridge = stop;