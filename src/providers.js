// Three ways to reach a model, behind one small interface.
//
// A model is named "<provider>:<model id>", for example
//   anthropic:claude-opus-5-5
//   openrouter:nvidia/nemotron-3-ultra-550b-a55b:free
//   ollama:qwen3.5:4b-q4_K_M
//
// createSession() returns an object with:
//   step({ allowTools })  -> one model call: { text, calls, usage, responseModel, responseId, finishReason }
//   addToolResults([...]) -> feeds tool results back
//   log                   -> a provider-neutral copy of the chat, for Sentry
import Anthropic from "@anthropic-ai/sdk";

export function parseSpec(spec) {
  const i = spec.indexOf(":");
  if (i < 0) throw new Error(`Model "${spec}" needs a provider prefix, like anthropic:, openrouter: or ollama:`);
  return { provider: spec.slice(0, i), model: spec.slice(i + 1) };
}

const factories = { anthropic: anthropicSession, openrouter: openRouterSession, ollama: ollamaSession };
export function registerProvider(name, factory) {
  factories[name] = factory;
}

export function createSession({ spec, system, userText, tools }) {
  const { provider, model } = parseSpec(spec);
  const factory = factories[provider];
  if (!factory) throw new Error(`Unknown provider "${provider}" in "${spec}"`);
  const log = [{ role: "user", text: userText }];
  const session = factory({ model, system, userText, tools, log });
  return Object.assign(session, { provider, model, spec, log });
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });

// ---------- Claude, through the official SDK ----------

// USD per million tokens. From Anthropic's price list (cached 2026-11-03).
// Cache writes use the 5-minute rate, 1.25x input.
const CLAUDE_PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
// Server-side refusal fallback is offered on these models.
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5"]);

let anthropicClient;
function anthropicSession({ model, system, userText, tools, log }) {
  // Reads ANTHROPIC_API_KEY (or an `ant auth login` profile).
  anthropicClient ??= new Anthropic();
  const messages = [{ role: "user", content: userText }];
  const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const effort = process.env.CLAUDE_EFFORT || "medium";

  return {
    async step({ allowTools = true } = {}) {
      const params = {
        model,
        max_tokens: 16000,
        system,
        tools: toolDefs,
        // With no tools allowed, the model must answer in text.
        tool_choice: { type: allowTools ? "auto" : "none" },
        output_config: { effort },
        // Caches the growing chat, so each turn pays full price only for new tokens.
        cache_control: { type: "ephemeral" },
        messages,
      };
      if (FALLBACK_MODELS.has(model)) {
        // If a safety check declines a turn, the API re-runs it on a fallback model.
        params.betas = ["server-side-fallback-2026-07-01"];
        params.fallbacks = "default";
      }
      const response = await anthropicClient.beta.messages.create(params);
      if (response.stop_reason === "refusal") {
        throw new Error(`Claude refused (${response.stop_details?.category ?? "no category"})`);
      }
      // Keep the whole content (thinking blocks too) for the next request.
      messages.push({ role: "assistant", content: response.content });

      const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      const calls = response.content
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, rawArgs: JSON.stringify(b.input ?? {}) }));
      log.push({ role: "assistant", text, calls });

      const u = response.usage;
      const usage = emptyUsage();
      usage.cacheRead = u.cache_read_input_tokens ?? 0;
      usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
      // Sentry wants input tokens to include cached ones.
      usage.input = (u.input_tokens ?? 0) + usage.cacheRead + usage.cacheWrite;
      usage.output = u.output_tokens ?? 0;
      const price = CLAUDE_PRICES[response.model] ?? CLAUDE_PRICES[model];
      if (price) {
        usage.cost =
          ((u.input_tokens ?? 0) * price.input +
            usage.cacheWrite * price.input * 1.25 +
            usage.cacheRead * price.cacheRead +
            usage.output * price.output) /
          1e6;
      }
      return { text, calls, usage, responseModel: response.model, responseId: response.id, finishReason: response.stop_reason };
    },

    addToolResults(results) {
      messages.push({
        role: "user",
        content: results.map((r) => ({ type: "tool_result", tool_use_id: r.id, content: r.content, is_error: r.isError })),
      });
      for (const r of results) log.push({ role: "tool", id: r.id, content: r.content });
    },
  };
}

// ---------- OpenRouter (OpenAI-style API), for big free models ----------

function openRouterSession({ model, system, userText, tools, log }) {
  const messages = [
    { role: "system", content: system },
    { role: "user", content: userText },
  ];
  const toolDefs = tools.map((t) => ({ type: "function", function: t }));

  return {
    async step({ allowTools = true } = {}) {
      const body = { model, messages, tools: toolDefs, tool_choice: allowTools ? "auto" : "none", temperature: 0, usage: { include: true } };
      let res;
      for (let attempt = 1; attempt <= 3; attempt++) {
        res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            "content-type": "application/json",
            "x-title": "sentry-seo-agent",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(300000),
        });
        if (res.status !== 429 && res.status < 500) break;
        await new Promise((r) => setTimeout(r, 5000 * attempt));
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(`OpenRouter ${res.status}: ${data.error?.message ?? "no message"}`);

      const choice = data.choices?.[0] ?? {};
      const msg = choice.message ?? { role: "assistant", content: "" };
      const assistant = { role: "assistant", content: msg.content ?? "" };
      if (msg.tool_calls?.length) assistant.tool_calls = msg.tool_calls;
      messages.push(assistant);

      const calls = (msg.tool_calls ?? []).map((c) => ({ id: c.id, name: c.function?.name, rawArgs: c.function?.arguments || "{}" }));
      log.push({ role: "assistant", text: msg.content ?? "", calls });

      const u = data.usage ?? {};
      const usage = emptyUsage();
      usage.input = u.prompt_tokens ?? 0;
      usage.output = u.completion_tokens ?? 0;
      usage.cacheRead = u.prompt_tokens_details?.cached_tokens ?? 0;
      usage.reasoning = u.completion_tokens_details?.reasoning_tokens ?? 0;
      usage.cost = typeof u.cost === "number" ? u.cost : null;
      return { text: msg.content ?? "", calls, usage, responseModel: data.model ?? model, responseId: data.id, finishReason: choice.finish_reason };
    },

    addToolResults(results) {
      for (const r of results) {
        messages.push({ role: "tool", tool_call_id: r.id, content: r.content });
        log.push({ role: "tool", id: r.id, content: r.content });
      }
    },
  };
}

// ---------- Ollama on this computer, for a small local model ----------
// Uses Ollama's own /api/chat, because it lets us set the context size.
// The OpenAI-style endpoint keeps Ollama's default, which can cut off long chats.

function ollamaSession({ model, system, userText, tools, log }) {
  const base = process.env.OLLAMA_URL || "http://localhost:11434";
  const numCtx = Number(process.env.OLLAMA_NUM_CTX || 16384);
  const messages = [
    { role: "system", content: system },
    { role: "user", content: userText },
  ];
  const toolDefs = tools.map((t) => ({ type: "function", function: t }));
  let callCounter = 0;

  return {
    async step({ allowTools = true } = {}) {
      const body = { model, messages, stream: false, options: { temperature: 0, num_ctx: numCtx } };
      if (allowTools) body.tools = toolDefs;
      const res = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(900000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.error) throw new Error(`Ollama ${res.status}: ${data.error ?? "no message"}`);

      const msg = data.message ?? { role: "assistant", content: "" };
      // Ollama may not give tool calls an id, so make one.
      const calls = (msg.tool_calls ?? []).map((c) => ({
        id: c.id || `call_${++callCounter}`,
        name: c.function?.name,
        rawArgs: typeof c.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
      }));
      const assistant = { role: "assistant", content: msg.content ?? "" };
      if (msg.tool_calls?.length) assistant.tool_calls = msg.tool_calls;
      messages.push(assistant);
      log.push({ role: "assistant", text: msg.content ?? "", calls });

      const usage = emptyUsage();
      usage.input = data.prompt_eval_count ?? 0;
      usage.output = data.eval_count ?? 0;
      usage.cost = 0; // runs on this computer
      return { text: msg.content ?? "", calls, usage, responseModel: data.model ?? model, responseId: null, finishReason: data.done_reason };
    },

    addToolResults(results) {
      for (const r of results) {
        const name = log.findLast((m) => m.calls?.some((c) => c.id === r.id))?.calls.find((c) => c.id === r.id)?.name;
        messages.push({ role: "tool", content: r.content, tool_name: name });
        log.push({ role: "tool", id: r.id, content: r.content });
      }
    },
  };
}
