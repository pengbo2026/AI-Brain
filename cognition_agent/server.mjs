import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { Context } from "@deepseek-ai/cordis";
import LlmRuntime, { LlmAdapter } from "@deepseek-ai/dsh-llm";
import Ajv from "ajv";
import { schema, systemPrompt, verify, promptVersion, recapSchema, recapSystemPrompt, verifyRecap } from "./contract.mjs";
const valid = new Ajv().compile(schema);
const provider = "ai-brain-responses";
const model = process.env.COGNITION_MODEL || "gpt-6.1-sol";
const baseUrl = (process.env.COGNITION_MODEL_BASE_URL || "").replace(/\/+$/, "");
const endpoint = baseUrl ? `${baseUrl}/responses` : "";
const requestConfig = new AsyncLocalStorage();
async function currentProvider() {
  try {
    const state = JSON.parse(await readFile("/run/model-providers/providers.json","utf8"));
    if (state.activeId !== "deployment") {
      const item = state.providers.find(p => p.id === state.activeId);
      return {model:item.model, endpoint:item.endpoint + "/responses", key:item.key};
    }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  return {model, endpoint};
}
class ResponsesAdapter extends LlmAdapter {
  async *stream(options) {
    const config = requestConfig.getStore();
    if (!config.endpoint?.startsWith("https://")) {
      throw Error("请先在设置中为认知提炼配置 HTTPS 模型接口。");
    }
    const key = config.key || (
      await readFile("/run/secrets/cognition_api_key", "utf8")
    ).trim();
    const response = await fetch(config.endpoint, {
      method: "POST",
      redirect: "error",
      signal: options.signal,
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        store: false,
        reasoning: { effort: "minimal" },
        max_output_tokens: 6000,
        input: options.messages.map((m) => ({
          role: m.role,
          content: m.content.map((b) => ({ type: "input_text", text: b.text })),
        })),
        text: {
          format: {
            type: "json_schema",
            name: "cognition_extraction",
            strict: true,
            schema: config.recap ? recapSchema : schema,
          },
        },
      }),
    });
    if (!response.ok) throw Error("模型接口返回 HTTP " + response.status);
    const data = await response.json();
    const text =
      data.output_text ||
      (data.output || [])
        .flatMap((x) => x.content || [])
        .filter((x) => x.type === "output_text")
        .map((x) => x.text)
        .join("");
    if (!text || data.status === "incomplete")
      throw Error("模型输出为空或不完整");
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}
const ctx = new Context();
await ctx.plugin(LlmRuntime);
await ctx.plugin({
  name: "cognition-extraction",
  inject: ["llm"],
  apply(context) {
    context.llm.registerAdapter([provider], new ResponsesAdapter());
  },
});

let busy = false;
createServer(async (req, res) => {
  function send(status, body) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  }
  if (req.method === "GET" && req.url === "/health") {
    let config;
    try { config = await currentProvider(); } catch { return send(503,{ready:false}); }
    return send(200, {
      ready: ctx.llm.listProviders().some((p) => p.id === provider),
      model:config.model,
      prompt_version: promptVersion,
      harness: "@deepseek-ai/dsh-llm@0.2.2-rc.5",
    });
  }
  const recapRequest = req.method === "POST" && req.url === "/recap";
  if (req.method !== "POST" || (req.url !== "/extract" && !recapRequest))
    return send(404, { error: "接口不存在" });
  if (busy) return send(409, { error: "提炼服务正在处理另一项任务" });
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    return send(415, { error: "需要 JSON" });
  busy = true;
  try {
    let bytes = 0;
    const pieces = [];
    for await (const part of req) {
      bytes += part.length;
      if (bytes > 160000) throw Error("本次输入过大");
      pieces.push(part);
    }
    const input = JSON.parse(Buffer.concat(pieces).toString());
    if (
      !Array.isArray(input.chunks) ||
      !input.chunks.length ||
      input.chunks.length > (recapRequest || input.selection_mode === true ? 12 : 4) ||
      input.chunks.some(
        (c) => typeof c.text !== "string" || c.text.length > 3000,
      )
    )
      throw Error("片段超出输入契约");
    const config = await currentProvider();
    const output = await requestConfig.run({...config, recap:recapRequest}, async () => {
    let text = "";
    for await (const event of ctx.llm.stream({
      provider,
      model:config.model,
      signal: AbortSignal.timeout(160000),
      messages: [
        { role: "system", content: [{ type: "text", text: recapRequest ? recapSystemPrompt : systemPrompt }] },
        {
          role: "user",
          content: [{ type: "text", text: JSON.stringify(input) }],
        },
      ],
    })) {
      if (event.type === "text-delta") text += event.text;
      if (
        event.type === "finish" &&
        ["error", "aborted"].includes(event.reason.kind)
      )
        throw Error(event.reason.failure?.message || "模型调用失败");
    }
    return text;
    });
    const result = JSON.parse(output);
    if (!valid(result)) throw Error("模型结果未通过字段校验");
    send(200, {
      ...(recapRequest ? verifyRecap(result, input) : verify(result, input)),
      proposal_id: input.proposal_id,
      source_data_id: input.source_data_id,
      source_version: input.source_version,
      trace_id: input.trace_id,
      model_name: config.model,
      prompt_version: promptVersion,
    });
  } catch (error) {
    const message = String(error.message);
    const safe =
      message.match(/HTTP \d{3}/)?.[0] ||
      ([
        "模型结果未通过字段校验",
        "引文缺失、重复或无法唯一定位",
        "认知候选字段或证据关联无效",
        "模型输出为空或不完整",
      ].includes(message)
        ? message
        : "模型调用或响应校验失败");
    send(502, { error: safe });
  } finally {
    busy = false;
  }
}).listen(4178, "0.0.0.0");
