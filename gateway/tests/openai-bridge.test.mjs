// 桥翻译层测试：Gemini↔OpenAI 文本、工具调用（functionCall/tool_calls）往返、流式
// 覆盖：updateConfig 空值保护、503 守卫、模型名映射、tools 翻译、functionResponse 的 tool_call_id 匹配、流式结束标记
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { startOpenAIBridge, updateBridgeConfig, stopOpenAIBridge, _bridgeTest } from "../gw/openai-bridge.mjs";

const { geminiToOpenAI, openAIToGemini, mapFinishReason } = _bridgeTest;

after(() => stopOpenAIBridge());   // 桥是单例 http server，不关掉 node --test 会挂住

const freePort = () => new Promise((res) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
});

// 假 OpenAI 上游：捕获最后一次请求体，按 handler 决定响应
function fakeUpstream(handler) {
  const state = { last: null };
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
    state.last = { url: req.url, body };
    const out = handler(body, req);
    if (typeof out === "string") { res.writeHead(200, { "content-type": "application/json" }); res.end(out); }
    else if (out && out.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const line of out.lines) res.write(line + "\n\n");
      res.end();
    } else { res.writeHead(out.status || 200, { "content-type": "application/json" }); res.end(out.body ?? ""); }
  });
  return { srv, state, port: null };
}

const withBridge = async (upstream, fn) => {
  const up = fakeUpstream(upstream);
  await new Promise((r) => up.srv.listen(0, "127.0.0.1", r));
  up.port = up.srv.address().port;
  const bp = await freePort();
  const bridge = startOpenAIBridge(bp);
  updateBridgeConfig({ baseUrl: `http://127.0.0.1:${up.port}`, apiKey: "sk-test", defaultModel: "gpt-4o" });
  try { return await fn(bridge.url); }
  finally { up.srv.close(); }
};

const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const getSSE = async (url, body) => {
  const r = await post(url, body);
  assert.equal(r.status, 200);
  const text = await r.text();
  return [...text.split("\n\n")].filter((l) => l.startsWith("data:") && l.slice(5).trim() !== "[DONE]").map((l) => JSON.parse(l.slice(5).trim()));
};

test("updateConfig 空值保护 + 未配置 503", async () => {
  const bridge = startOpenAIBridge(await freePort());
  updateBridgeConfig({ baseUrl: "", apiKey: "", defaultModel: "" });
  let r = await fetch(`${bridge.url}/v1beta/models`);
  assert.equal(r.status, 503);
  r = await post(`${bridge.url}/v1beta/models/g:generateContent`, { contents: [] });
  assert.equal(r.status, 503);
  // 填上再「清空」：空值应被忽略，baseUrl 保留 —— 此时不再 503，而是去连上游（连不上 → 502）
  updateBridgeConfig({ baseUrl: "http://127.0.0.1:1/v1", apiKey: "sk-1", defaultModel: "m" });
  updateBridgeConfig({ baseUrl: "", apiKey: "", defaultModel: null });
  r = await post(`${bridge.url}/v1beta/models/g:generateContent`, { contents: [] });
  assert.equal(r.status, 502);
});

test("非流式文本往返：Gemini 请求 → OpenAI 上游 → Gemini 响应", async () => {
  const out = await withBridge((body) => JSON.stringify({
    id: "chatcmpl-1", choices: [{ index: 0, message: { role: "model", content: "你好" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }), async (url) => {
    const r = await post(`${url}/v1beta/models/gemini-4-neon:generateContent`, {
      systemInstruction: { parts: [{ text: "你是助手" }] },
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      generationConfig: { maxOutputTokens: 100, temperature: 0.7, topP: 0.9 },
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual(j.candidates[0].content.parts, [{ text: "你好" }]);
    assert.equal(j.candidates[0].finishReason, "STOP");
    assert.equal(j.usageMetadata.totalTokenCount, 5);
    return j;
  });
  assert.ok(out);
});

test("模型名映射：agy 传来的 gemini-* 名被替换成配置的 defaultModel", async () => {
  let captured = null;
  await withBridge((body) => { captured = body; return JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }); }, async (url) => {
    await post(`${url}/v1beta/models/gemini-4-neon:generateContent`, { contents: [{ role: "user", parts: [{ text: "x" }] }] });
    assert.equal(captured.model, "gpt-4o");
  });
});

test("tools 翻译：Gemini functionDeclarations → OpenAI tools", async () => {
  let captured = null;
  await withBridge((body) => { captured = body; return JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }); }, async (url) => {
    await post(`${url}/v1beta/models/g:generateContent`, {
      contents: [{ role: "user", parts: [{ text: "x" }] }],
      tools: [{ functionDeclarations: [{ name: "get_weather", description: "查天气", parameters: { type: "object", properties: { city: { type: "string" } } } }] }],
    });
    assert.deepEqual(captured.tools, [{
      type: "function",
      function: { name: "get_weather", description: "查天气", parameters: { type: "object", properties: { city: { type: "string" } } } },
    }]);
  });
});

test("工具调用往返：functionCall → tool_calls，functionResponse 靠名字匹配 tool_call_id", async () => {
  await withBridge((body) => JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"北京\"}" } }] }, finish_reason: "tool_calls" }] }), async (url) => {
    // 第一轮：模型发起 functionCall
    await post(`${url}/v1beta/models/g:generateContent`, {
      contents: [{ role: "user", parts: [{ text: "北京天气" }] }],
    });
    // 第二轮：agy 带回 functionResponse —— 上游必须看到 role:tool 且 id 对得上
    const r2 = await post(`${url}/v1beta/models/g:generateContent`, {
      contents: [
        { role: "user", parts: [{ text: "北京天气" }] },
        { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "北京" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { temp: 5 } } }] },
      ],
    });
    assert.equal(r2.status, 200);
  });
});

test("functionCall → OpenAI tool_calls（上游看到的消息形状）", async () => {
  let captured = null;
  await withBridge((body) => { captured = body; return JSON.stringify({ choices: [{ message: { content: null }, finish_reason: "stop" }] }); }, async (url) => {
    await post(`${url}/v1beta/models/g:generateContent`, {
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ functionCall: { name: "run", args: { a: 1 } } }, { text: "我来执行" }] },
      ],
    });
    const toolMsg = captured.messages.find((m) => m.role === "assistant" && m.tool_calls);
    assert.ok(toolMsg, "assistant 消息应带 tool_calls");
    assert.equal(toolMsg.content, "我来执行");
    assert.equal(toolMsg.tool_calls[0].function.name, "run");
    assert.deepEqual(JSON.parse(toolMsg.tool_calls[0].function.arguments), { a: 1 });
    assert.match(toolMsg.tool_calls[0].id, /^call_/);
  });
});

test("OpenAI tool_calls → Gemini functionCall parts", async () => {
  const out = await withBridge((body) => JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "call_x", type: "function", function: { name: "search", arguments: "{\"q\":\"test\"}" } }] }, finish_reason: "tool_calls" }],
  }), async (url) => {
    const j = await (await post(`${url}/v1beta/models/g:generateContent`, { contents: [{ role: "user", parts: [{ text: "q" }] }] })).json();
    assert.deepEqual(j.candidates[0].content.parts, [{ functionCall: { name: "search", args: { q: "test" } } }]);
    assert.equal(j.candidates[0].finishReason, "STOP");
    return j;
  });
  assert.ok(out);
});

test("流式文本：增量文本块 + 结束标记带 finishReason 与 usage", async () => {
  await withBridge(() => ({ stream: true, lines: [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "你" } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "好" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } })}`,
    "data: [DONE]",
  ] }), async (url) => {
    const chunks = await getSSE(`${url}/v1beta/models/g:streamGenerateContent`, { contents: [{ role: "user", parts: [{ text: "hi" }] }] });
    assert.equal(chunks[0].candidates[0].content.parts[0].text, "你");
    assert.equal(chunks[1].candidates[0].content.parts[0].text, "好");
    assert.equal(chunks[1].candidates[0].finishReason, "STOP");
    assert.equal(chunks[1].usageMetadata.totalTokenCount, 3);
    assert.ok(chunks.length >= 2);
  });
});

test("流式工具调用：碎片按 index 累积，结束标记发出完整 functionCall（无文本也要发结束块）", async () => {
  await withBridge(() => ({ stream: true, lines: [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "calc", arguments: "" } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a"' } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, finish_reason: "tool_calls" }] })}`,
    "data: [DONE]",
  ] }), async (url) => {
    const chunks = await getSSE(`${url}/v1beta/models/g:streamGenerateContent`, { contents: [{ role: "user", parts: [{ text: "算一下" }] }] });
    // 中间块不发半截 functionCall
    for (const c of chunks.slice(0, -1)) {
      assert.ok(!c.candidates[0].content.parts.some((p) => p.functionCall), "中间块不应有 functionCall");
    }
    const last = chunks[chunks.length - 1];
    assert.ok(last.candidates[0].content.parts.some((p) => p.functionCall && p.functionCall.name === "calc"), "结束块应带完整 functionCall");
    assert.deepEqual(last.candidates[0].content.parts.find((p) => p.functionCall).functionCall.args, { a: 1 });
  });
});

test("流式无文本纯工具调用：仍要发出结束标记（旧代码只在 fullText 时发，会卡住 agy）", async () => {
  await withBridge(() => ({ stream: true, lines: [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "f", arguments: "{}" } }] } }] })}`,
    "data: [DONE]",
  ] }), async (url) => {
    const chunks = await getSSE(`${url}/v1beta/models/g:streamGenerateContent`, { contents: [{ role: "user", parts: [{ text: "go" }] }] });
    const last = chunks[chunks.length - 1];
    assert.ok(last.candidates[0].content.parts.length >= 1, "无文本流也要有结束标记");
    assert.ok(last.candidates[0].content.parts[0].functionCall);
  });
});

test("mapFinishReason 映射", () => {
  assert.equal(mapFinishReason("stop"), "STOP");
  assert.equal(mapFinishReason("length"), "MAX_TOKENS");
  assert.equal(mapFinishReason("tool_calls"), "STOP");
  assert.equal(mapFinishReason("content_filter"), "SAFETY");
  assert.equal(mapFinishReason("weird"), "STOP");
});

test("纯函数直测：systemInstruction 进系统消息、functionResponse 字符串化", () => {
  const out = geminiToOpenAI({
    systemInstruction: { parts: [{ text: "sys" }] },
    contents: [
      { role: "user", parts: [{ text: "问" }] },
      { role: "model", parts: [{ functionCall: { name: "f", args: { x: 1 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "f", response: { ok: true } } }] },
    ],
  }, "gemini-x", false);
  assert.equal(out.messages[0].role, "system");
  assert.equal(out.messages[1].role, "user");
  assert.equal(out.messages[2].tool_calls[0].function.name, "f");
  const toolMsg = out.messages[3];
  assert.equal(toolMsg.role, "tool");
  assert.equal(toolMsg.tool_call_id, out.messages[2].tool_calls[0].id);
  assert.deepEqual(JSON.parse(toolMsg.content), { ok: true });
});

test("openAIToGemini：文本 + tool_calls 混合 parts 与 usageMetadata", () => {
  const j = openAIToGemini({
    choices: [{ index: 0, message: { role: "assistant", content: "调用工具：", tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  });
  assert.deepEqual(j.candidates[0].content.parts, [
    { text: "调用工具：" },
    { functionCall: { name: "t", args: {} } },
  ]);
  assert.equal(j.usageMetadata.totalTokenCount, 5);
});