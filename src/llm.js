// Wraps one model call in a Sentry `gen_ai.chat` span, for any provider.
import * as Sentry from "@sentry/node";

const MAX_PART = 4000; // keep span attributes small
const clip = (s) => (typeof s === "string" && s.length > MAX_PART ? s.slice(0, MAX_PART) + "..." : s);

// The session's neutral log -> the { role, parts } shape Sentry reads.
export function toSentryMessages(log) {
  return log.map((m) => {
    if (m.role === "tool") {
      return { role: "tool", parts: [{ type: "tool_call_response", id: m.id, response: clip(m.content) }] };
    }
    const parts = [];
    if (m.text) parts.push({ type: "text", content: clip(m.text) });
    for (const c of m.calls ?? []) parts.push({ type: "tool_call", id: c.id, name: c.name, arguments: clip(c.rawArgs) });
    return { role: m.role, parts };
  });
}

export async function tracedStep(session, { allowTools = true, agentName, system, tools }) {
  return Sentry.startSpan(
    {
      op: "gen_ai.chat",
      name: `chat ${session.model}`,
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": session.provider,
        "gen_ai.request.model": session.model,
        "gen_ai.agent.name": agentName,
        "gen_ai.system_instructions": clip(system),
        "gen_ai.input.messages": JSON.stringify(toSentryMessages(session.log)),
        "gen_ai.tool.definitions": allowTools ? JSON.stringify(tools) : undefined,
      },
    },
    async (span) => {
      let out;
      try {
        out = await session.step({ allowTools });
      } catch (err) {
        span.setStatus({ code: 2, message: "internal_error" });
        span.setAttribute("error.type", err.constructor?.name ?? "Error");
        throw err;
      }
      const { usage } = out;
      span.setAttributes({
        "gen_ai.response.model": out.responseModel,
        "gen_ai.response.id": out.responseId ?? undefined,
        "gen_ai.response.finish_reasons": JSON.stringify([out.finishReason]),
        "gen_ai.output.messages": JSON.stringify(toSentryMessages([{ role: "assistant", text: out.text, calls: out.calls }])),
        "gen_ai.usage.input_tokens": usage.input,
        "gen_ai.usage.output_tokens": usage.output,
        "gen_ai.usage.total_tokens": usage.input + usage.output,
        "gen_ai.usage.cache_read.input_tokens": usage.cacheRead,
        "gen_ai.usage.cache_creation.input_tokens": usage.cacheWrite,
        "gen_ai.usage.reasoning.output_tokens": usage.reasoning,
      });
      // Our own cost figure (OpenRouter's bill, Claude's price list, or 0 for local).
      // Sentry keeps a custom total and does not overwrite it.
      if (typeof usage.cost === "number") span.setAttribute("gen_ai.cost.total_tokens", usage.cost);
      return out;
    },
  );
}
