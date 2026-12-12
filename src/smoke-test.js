// Checks the agent loop and the Sentry spans with a fake model and no keys.
// npm run smoke -- https://example.com
// The tools hit the real site. The model replies are scripted. Nothing leaves for Sentry.
import * as Sentry from "@sentry/node";
import { registerProvider } from "./providers.js";

const site = process.argv[2] || "https://example.com";
const envelopes = [];
Sentry.init({
  dsn: "https://public@o0.ingest.sentry.io/0",
  tracesSampleRate: 1.0,
  tracePropagationTargets: [],
  dataCollection: { genAI: { inputs: true, outputs: true } },
  transport: (options) =>
    Sentry.createTransport(options, async (req) => {
      envelopes.push(typeof req.body === "string" ? req.body : new TextDecoder().decode(req.body));
      return { statusCode: 200 };
    }),
});

// Scripted model: a good call and a bad call, then a page, then the report.
registerProvider("fake", ({ log }) => {
  const script = [
    [call("c1", "fetch_robots_txt", {}), call("c2", "fetch_page", { url: "about-us" })],
    [call("c3", "fetch_page", { url: site })],
    "## Summary\nFake report.\n## Problems\n1. None.\n## What I checked\nrobots.txt, home page",
  ];
  let turn = 0;
  return {
    async step() {
      const next = script[turn++];
      const calls = typeof next === "string" ? [] : next;
      const text = typeof next === "string" ? next : "";
      log.push({ role: "assistant", text, calls });
      return {
        text, calls, responseModel: "fake-model", responseId: `gen-${turn}`, finishReason: calls.length ? "tool_calls" : "stop",
        usage: { input: 1000 * turn, output: 100, cacheRead: 500 * (turn - 1), cacheWrite: 0, reasoning: 0, cost: 0.001 * turn },
      };
    },
    addToolResults(results) {
      for (const r of results) log.push({ role: "tool", id: r.id, content: r.content });
    },
  };
});
function call(id, name, args) {
  return { id, name, rawArgs: JSON.stringify(args) };
}

const { runAgent } = await import("./agent.js");
const { report, stats } = await runAgent({ site, spec: "fake:fake-model" });
await Sentry.flush(5000);

console.log("stats:", JSON.stringify(stats));
console.log("report starts:", report.slice(0, 40).replace(/\n/g, " "));

// Print every span Sentry would have sent.
const spans = [];
for (const env of envelopes) {
  for (const line of env.split("\n").filter(Boolean)) {
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (item.type === "transaction") {
      spans.push({ op: item.contexts?.trace?.op, description: item.transaction, status: item.contexts?.trace?.status, data: item.contexts?.trace?.data }, ...(item.spans || []));
    }
    if (Array.isArray(item.items)) spans.push(...item.items);
  }
}
console.log(`\nenvelopes: ${envelopes.length}, spans: ${spans.length}`);
for (const s of spans) {
  const d = s.data || s.attributes || {};
  const get = (k) => (d[k] && typeof d[k] === "object" && "value" in d[k] ? d[k].value : d[k]);
  console.log(
    `${s.op ?? get("sentry.op")} | ${s.description || s.name} | status=${s.status ?? "-"}`,
    `| provider=${get("gen_ai.provider.name") ?? "-"} | conv=${get("gen_ai.conversation.id") ?? "-"} | in=${get("gen_ai.usage.input_tokens") ?? "-"} | cached=${get("gen_ai.usage.cache_read.input_tokens") ?? "-"} | cost=${get("gen_ai.cost.total_tokens") ?? "-"} | err=${get("error.type") ?? "-"}`,
  );
}
