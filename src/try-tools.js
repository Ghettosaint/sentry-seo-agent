// Runs the tools by hand, with no model and no keys: npm run tools -- https://example.com
import { createToolbox } from "./tools.js";

const site = process.argv[2];
if (!site) {
  console.log("Usage: npm run tools -- https://example.com");
  process.exit(1);
}
const { handlers } = createToolbox({ site, maxPages: 3 });
const show = async (label, fn) => {
  try {
    const out = await fn();
    console.log(`\n## ${label}\n`, JSON.stringify(out, null, 2).slice(0, 1500));
  } catch (err) {
    console.log(`\n## ${label}\n  error ${err.code || err.name}: ${err.message}`);
  }
};

const robots = await handlers.fetch_robots_txt().catch(() => ({ sitemaps: [] }));
await show("fetch_robots_txt", async () => robots);
if (robots.sitemaps[0]) await show("fetch_sitemap", () => handlers.fetch_sitemap({ url: robots.sitemaps[0] }));
await show("fetch_page (home)", () => handlers.fetch_page({ url: site }));
await show("check_urls", () => handlers.check_urls({ urls: [site, new URL("/this-page-does-not-exist-404", site).href] }));
await show("fetch_page (other host, should fail)", () => handlers.fetch_page({ url: "https://example.com/" }));
await show("fetch_page (bad url, should fail)", () => handlers.fetch_page({ url: "about-us" }));
