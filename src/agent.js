// The SEO audit agent: a tool loop inside a Sentry `gen_ai.invoke_agent` span.
import * as Sentry from "@sentry/node";
import { randomUUID } from "node:crypto";
import { tracedStep, toSentryMessages } from "./llm.js";
import { createSession } from "./providers.js";
import { createToolbox, toolDefinitions, ToolError } from "./tools.js";

export const AGENT_NAME = "seo_auditor";
const MAX_STEPS = Number(process.env.MAX_STEPS || 20);
const MAX_PAGES = Number(process.env.MAX_PAGES || 12);

const SYSTEM_PROMPT = `You are an SEO auditor. You audit one website with the tools you have.

How to work:
1. Start with robots.txt, then the sitemap, then the home page.
2. Pick up to ${MAX_PAGES} important pages (home, main sections, a few articles or products) and fetch them.
3. Check internal links you saw for broken ones with check_urls.
4. Then write the report. Stop calling tools when you have enough.

Rules:
- Only state facts you saw in tool results. Give the URL and the exact value for each problem.
- If a tool fails, read the error and change what you do. Do not repeat the same failing call.
- You have a page budget of ${MAX_PAGES} fetch_page calls.

The report is Markdown, in English, with these parts:
## Summary (3-5 sentences)
## Problems (a numbered list, most serious first; each item: what, where (URL), evidence, how to fix)
## What I checked (the pages and files you looked at)`;

// spec is "<provider>:<model>", for example "anthropic:claude-opus-5-5".
export async function runAgent({ site, spec, conversationId = `audit_${randomUUID().slice(0, 8)}` }) {
  return Sentry.withIsolationScope(() =>
    Sentry.startNewTrace(async () => {
      // Give the date: without it, one model decided it was 2025 and called 2026 dates "future".
      const today = new Date().toISOString().slice(0, 10);
      const userText = `Today is ${today}. Audit this site: ${site}`;
      const session = createSession({ spec, system: SYSTEM_PROMPT, userText, tools: toolDefinitions });
      Sentry.setConversationId(conversationId);
      Sentry.setTag("model", session.model);
      Sentry.setTag("provider", session.provider);
      Sentry.setTag("site", new URL(site).host);

      const toolbox = createToolbox({ site, maxPages: MAX_PAGES });
      const stats = {
        spec, provider: session.provider, model: session.model, site, conversationId,
        steps: 0, toolCalls: 0, toolErrors: 0, errorsByCode: {}, input: 0, output: 0, cacheRead: 0, cost: 0, ms: 0, hitStepLimit: false,
      };
      const started = Date.now();
      const stepOpts = { agentName: AGENT_NAME, system: SYSTEM_PROMPT, tools: toolDefinitions };

      const report = await Sentry.startSpan(
        {
          op: "gen_ai.invoke_agent",
          name: `invoke_agent ${AGENT_NAME}`,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": AGENT_NAME,
            "gen_ai.provider.name": session.provider,
            "gen_ai.request.model": session.model,
            "gen_ai.pipeline.name": "seo-audit",
            "gen_ai.system_instructions": SYSTEM_PROMPT,
            "gen_ai.input.messages": JSON.stringify(toSentryMessages(session.log)),
            "gen_ai.tool.definitions": JSON.stringify(toolDefinitions),
          },
        },
        async (agentSpan) => {
          stats.traceId = agentSpan.spanContext().traceId;
          let text = null;
          while (stats.steps < MAX_STEPS) {
            stats.steps++;
            const out = await tracedStep(session, stepOpts);
            addUsage(stats, out.usage);
            if (!out.calls.length) {
              text = out.text;
              break;
            }
            const results = [];
            for (const call of out.calls) results.push(await runTool(call, toolbox, stats));
            session.addToolResults(results);
          }

          if (text === null) {
            // Out of steps: one more call with tools turned off, so it must write the report.
            stats.hitStepLimit = true;
            Sentry.setTag("hit_step_limit", "yes");
            const out = await tracedStep(session, { ...stepOpts, allowTools: false });
            addUsage(stats, out.usage);
            text = out.text;
          }

          agentSpan.setAttributes({
            "gen_ai.output.messages": JSON.stringify(toSentryMessages([{ role: "assistant", text }])),
            "gen_ai.usage.input_tokens": stats.input,
            "gen_ai.usage.output_tokens": stats.output,
            "gen_ai.usage.total_tokens": stats.input + stats.output,
            // Without these, Sentry priced the agent span as if nothing came from the
            // cache: $0.94 for a Claude run that really cost $0.39.
            "gen_ai.usage.cache_read.input_tokens": stats.cacheRead,
            "gen_ai.cost.total_tokens": stats.cost,
            "seo_agent.steps": stats.steps,
            "seo_agent.tool_calls": stats.toolCalls,
            "seo_agent.tool_errors": stats.toolErrors,
          });
          return text;
        },
      );

      stats.ms = Date.now() - started;
      return { report, stats };
    }),
  );
}

function addUsage(stats, usage) {
  stats.input += usage.input;
  stats.output += usage.output;
  stats.cacheRead += usage.cacheRead;
  if (typeof usage.cost === "number") stats.cost += usage.cost;
}

async function runTool(call, toolbox, stats) {
  const { id, name, rawArgs } = call;
  const description = toolDefinitions.find((t) => t.name === name)?.description;
  stats.toolCalls++;

  return Sentry.startSpan(
    {
      op: "gen_ai.execute_tool",
      name: `execute_tool ${name}`,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": AGENT_NAME,
        "gen_ai.tool.name": name,
        "gen_ai.tool.description": description,
        "gen_ai.tool.call.arguments": rawArgs,
      },
    },
    async (span) => {
      try {
        const handler = toolbox.handlers[name];
        if (!handler) throw new ToolError("unknown_tool", `There is no tool named ${name}`);
        let args;
        try {
          args = JSON.parse(rawArgs);
        } catch {
          throw new ToolError("bad_arguments", `Arguments are not valid JSON: ${rawArgs.slice(0, 200)}`);
        }
        const out = JSON.stringify(await handler(args ?? {}));
        span.setAttribute("gen_ai.tool.call.result", out.length > 8000 ? out.slice(0, 8000) + "..." : out);
        return { id, content: out, isError: false };
      } catch (err) {
        const code = err instanceof ToolError ? err.code : err.constructor.name;
        stats.toolErrors++;
        stats.errorsByCode[code] = (stats.errorsByCode[code] || 0) + 1;
        span.setStatus({ code: 2, message: "internal_error" });
        span.setAttribute("error.type", code);
        const out = JSON.stringify({ error: code, message: err.message });
        span.setAttribute("gen_ai.tool.call.result", out);
        // The model gets the error text and can try something else.
        return { id, content: out, isError: true };
      }
    },
  );
}
