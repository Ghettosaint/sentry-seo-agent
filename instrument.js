// Loaded with `node --import ./instrument.js` so Sentry starts before the app.
import * as Sentry from "@sentry/node";

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT || "development",
    release: "sentry-seo-agent@0.1.0",
    // Keep every trace. The agent runs a few times, not thousands.
    tracesSampleRate: 1.0,
    // Do not send Sentry trace headers to OpenRouter or to the audited site.
    tracePropagationTargets: [],
    // Record prompts, replies and tool data, so the traces show what the model saw.
    dataCollection: { genAI: { inputs: true, outputs: true } },
    // The agent writes its own gen_ai spans for every provider. Turn off the
    // automatic Claude and OpenAI spans so each model call is not counted twice.
    integrations: (defaults) => defaults.filter((i) => i.name !== "Anthropic_AI" && i.name !== "OpenAI"),
  });
} else {
  console.warn("SENTRY_DSN is not set. The agent runs, but nothing goes to Sentry.");
}
