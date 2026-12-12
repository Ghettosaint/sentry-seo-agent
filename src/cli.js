// npm run audit -- <site> [--model <provider:model>]
// npm run compare -- <site>
import * as Sentry from "@sentry/node";
import { mkdir, writeFile } from "node:fs/promises";
import { runAgent } from "./agent.js";
import { parseSpec } from "./providers.js";

const DEFAULT_MODELS = [
  "anthropic:claude-opus-5-5",
  "openrouter:nvidia/nemotron-3-ultra-550b-a55b:free",
  "ollama:qwen3.5:4b-q4_K_M",
];
const MODELS = process.env.MODELS ? process.env.MODELS.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_MODELS;

const [command, site, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (!["audit", "compare"].includes(command) || !site) {
  console.log("Usage:\n  npm run audit -- https://example.com [--model anthropic:claude-opus-5-5]\n  npm run compare -- https://example.com");
  process.exit(1);
}

const specs = command === "compare" ? MODELS : [flag("model") || MODELS[0]];
const missing = [];
for (const spec of specs) {
  const { provider } = parseSpec(spec);
  if (provider === "openrouter" && !process.env.OPENROUTER_API_KEY) missing.push("OPENROUTER_API_KEY");
  if (provider === "anthropic" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.warn("ANTHROPIC_API_KEY is not set. The Claude SDK will try an `ant auth login` profile.");
  }
}
if (missing.length) {
  console.error(`Missing in .env: ${[...new Set(missing)].join(", ")} (see .env.example)`);
  process.exit(1);
}

const host = new URL(site).host;
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
await mkdir("reports", { recursive: true });

const rows = [];
for (const spec of specs) {
  console.log(`\n> ${spec} is auditing ${site} ...`);
  try {
    const { report, stats } = await runAgent({ site, spec });
    const file = `reports/${stamp}_${host}_${spec.replace(/[^\w.-]+/g, "_")}.md`;
    await writeFile(file, `<!-- model: ${spec} | trace: ${stats.traceId} -->\n\n${report}\n`);
    rows.push(stats);
    console.log(`  done in ${(stats.ms / 1000).toFixed(1)} s, report: ${file}`);
  } catch (err) {
    console.error(`  failed: ${err.message}`);
    Sentry.captureException(err);
    rows.push({ spec, failed: err.message });
  }
}

console.log("\n| model | time | steps | tool calls | tool errors | input tokens | cached | output tokens | cost (USD) |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  if (r.failed) {
    console.log(`| ${r.spec} | failed: ${r.failed} ||||||||`);
    continue;
  }
  console.log(
    `| ${r.spec} | ${(r.ms / 1000).toFixed(1)} s | ${r.steps}${r.hitStepLimit ? " (limit)" : ""} | ${r.toolCalls} | ${r.toolErrors} | ${r.input} | ${r.cacheRead} | ${r.output} | ${r.cost.toFixed(4)} |`,
  );
}
await writeFile(`reports/${stamp}_${host}_runs.json`, JSON.stringify(rows, null, 2));

await Sentry.flush(15000);
