# sentry-seo-agent

An SEO audit agent that runs the same job with three models: Claude through the Anthropic API, a big free open-weight model through OpenRouter, and a small model on a laptop through Ollama. Sentry Agent Tracing records every model call and tool call, so you can compare them on time, tokens, cost and mistakes.

Built for the DEV Sentry Agent Tracing Challenge (December 2026).

## What the agent does

You give it a site. It reads `robots.txt`, the sitemap and up to 12 pages, checks links, and writes a Markdown report of SEO problems. Each problem has the URL, the evidence and a fix.

It has four tools. All of them only read public pages.

- `fetch_page` gets one page of the audited site: status, redirects, title, meta description, robots, canonical, hreflang tags with their URLs, H1, headings, word count, images without alt, JSON-LD types and internal links.
- `fetch_robots_txt` gets `robots.txt` and the sitemaps it names.
- `fetch_sitemap` lists the URLs in a sitemap or sitemap index, 50 at a time (`offset` for the rest).
- `check_urls` sends HEAD requests to up to 20 URLs to find broken links.

`fetch_page` and `fetch_sitemap` refuse other hosts. A tool that fails returns the error to the model, so the model can try something else.

## The three models

A model is written as `<provider>:<model id>`. The defaults are:

- `anthropic:claude-opus-5-5` uses the official `@anthropic-ai/sdk` with adaptive thinking (effort from `CLAUDE_EFFORT`, default `medium`), prompt caching on the growing chat, and the server-side refusal fallback.
- `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free` is a free model on OpenRouter. Free models have a daily request limit.
- `ollama:qwen3.5:4b-q4_K_M` runs on your own computer through Ollama's `/api/chat`, with the context size set by `OLLAMA_NUM_CTX`.

Change them with `MODELS` in `.env`.

## How it is traced

Each audit is one trace with its own conversation ID.

```
invoke_agent seo_auditor          (gen_ai.invoke_agent, total tokens)
├─ chat <model>                   (gen_ai.chat, tokens, cache reads, cost)
├─ execute_tool fetch_robots_txt  (gen_ai.execute_tool, arguments and result)
├─ execute_tool fetch_page        (status error + error.type when it fails)
├─ chat <model>
└─ ...
```

The spans are written by hand in `src/agent.js` and `src/llm.js`, with the attribute names from Sentry's manual instrumentation guide, so all three providers look the same in Sentry. Sentry's automatic Anthropic and OpenAI integrations are turned off in `instrument.js` so no call is counted twice.

Cost on each `chat` span is set as `gen_ai.cost.total_tokens`: the bill OpenRouter reports, the Anthropic price list for Claude (in `src/providers.js`), or 0 for the local model. Failed tool calls set the span status to error and `error.type` to a short code such as `bad_arguments`, `other_host` or `page_budget_spent`, so they show up in the Tool Errors widget.

## Run it

You need Node 22 or newer and a Sentry account (the free Developer plan has Agent Tracing). For the models: an Anthropic API key, a free OpenRouter key, and Ollama with the model pulled (`ollama pull qwen3.5:4b-q4_K_M`).

```
npm install
cp .env.example .env     # then fill in the keys
npm run compare -- https://your-site.com
```

`compare` runs each model in turn on the same site. It prints a table and saves the reports in `reports/`. To run one model:

```
npm run audit -- https://your-site.com --model ollama:qwen3.5:4b-q4_K_M
```

Two checks that need no keys:

```
npm run tools -- https://your-site.com   # runs the tools by hand
npm run smoke -- https://your-site.com   # runs the loop with a fake model and prints the spans
```

## Where to look in Sentry

- Dashboards > AI Agents: the Overview, Models and Tools tabs.
- Open one trace to see the AI spans in order.
- Conversations: one row per audit.
- Filter by the `model` or `provider` tag to put the runs side by side.
