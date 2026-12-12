// The SEO tools the agent can call. Each one only reads public pages.
import * as cheerio from "cheerio";

const USER_AGENT = "sentry-seo-agent/0.1 (SEO audit demo; read-only)";
const TIMEOUT_MS = 15000;

// A tool error the model can read and the trace can count.
export class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToolError";
    this.code = code; // short, low-cardinality: bad_arguments, other_host, http_error, ...
  }
}

function parseUrl(value, field = "url") {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
    return u;
  } catch {
    throw new ToolError("bad_arguments", `${field} is not a full http(s) URL: ${JSON.stringify(value)}`);
  }
}

async function get(url, { method = "GET", maxRedirects = 5 } = {}) {
  const chain = [];
  let current = url;
  const started = Date.now();
  for (let i = 0; i <= maxRedirects; i++) {
    let res;
    try {
      res = await fetch(current, {
        method,
        redirect: "manual",
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const code = err.name === "TimeoutError" ? "timeout" : "network_error";
      throw new ToolError(code, `${code} for ${current}: ${err.message}`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      const next = new URL(res.headers.get("location"), current).href;
      chain.push({ from: current, status: res.status, to: next });
      current = next;
      continue;
    }
    return { res, finalUrl: current, chain, ms: Date.now() - started };
  }
  throw new ToolError("redirect_loop", `More than ${maxRedirects} redirects from ${url}`);
}

const clip = (s, n) => (s && s.length > n ? s.slice(0, n) + "..." : s);
const text = (s) => (s || "").replace(/\s+/g, " ").trim();

// Holds the audit's rules: which host is allowed, and how many pages are left.
export function createToolbox({ site, maxPages = 12 }) {
  const home = parseUrl(site, "site");
  const host = home.host.replace(/^www\./, "");
  let pagesLeft = maxPages;

  function sameHost(u) {
    if (u.host.replace(/^www\./, "") !== host) {
      throw new ToolError("other_host", `Only pages on ${host} may be fetched, not ${u.host}`);
    }
  }

  const handlers = {
    async fetch_page({ url }) {
      const u = parseUrl(url);
      sameHost(u);
      if (pagesLeft <= 0) {
        throw new ToolError("page_budget_spent", `The page budget (${maxPages}) is spent. Write the report now.`);
      }
      pagesLeft--;
      const { res, finalUrl, chain, ms } = await get(u.href);
      const type = res.headers.get("content-type") || "";
      const out = {
        url: u.href,
        final_url: finalUrl,
        status: res.status,
        redirects: chain,
        response_ms: ms,
        content_type: type,
        x_robots_tag: res.headers.get("x-robots-tag"),
        pages_left: pagesLeft,
      };
      if (!type.includes("html")) return out;
      const html = await res.text();
      const $ = cheerio.load(html);
      const finalHost = new URL(finalUrl).host;
      const internal = new Set();
      let external = 0;
      $("a[href]").each((_, a) => {
        try {
          const link = new URL($(a).attr("href"), finalUrl);
          if (!link.protocol.startsWith("http")) return;
          link.hash = "";
          if (link.host === finalHost) internal.add(link.href);
          else external++;
        } catch {}
      });
      const images = $("img");
      const missingAlt = images.filter((_, img) => !text($(img).attr("alt"))).length;
      const jsonLdTypes = [];
      $('script[type="application/ld+json"]').each((_, s) => {
        try {
          const data = JSON.parse($(s).text());
          const items = Array.isArray(data) ? data : data["@graph"] || [data];
          for (const it of items) if (it && it["@type"]) jsonLdTypes.push([].concat(it["@type"]).join("/"));
        } catch {
          jsonLdTypes.push("INVALID_JSON");
        }
      });
      const title = text($("title").first().text());
      const description = text($('meta[name="description"]').attr("content"));
      Object.assign(out, {
        lang: $("html").attr("lang") || null,
        title,
        title_length: title.length,
        meta_description: clip(description, 300),
        meta_description_length: description.length,
        meta_robots: $('meta[name="robots"]').attr("content") || null,
        canonical: $('link[rel="canonical"]').attr("href") || null,
        hreflang_count: $('link[rel="alternate"][hreflang]').length,
        // Where each hreflang tag points. Without this, models guessed the URLs.
        hreflang: $('link[rel="alternate"][hreflang]')
          .slice(0, 10)
          .map((_, l) => ({ lang: $(l).attr("hreflang"), href: $(l).attr("href") }))
          .get(),
        h1: $("h1").map((_, h) => clip(text($(h).text()), 120)).get(),
        headings: $("h2, h3")
          .slice(0, 20)
          .map((_, h) => `${h.tagName}: ${clip(text($(h).text()), 80)}`)
          .get(),
        word_count: text($("body").text()).split(" ").filter(Boolean).length,
        images: images.length,
        images_missing_alt: missingAlt,
        og_title: $('meta[property="og:title"]').attr("content") || null,
        og_image: $('meta[property="og:image"]').attr("content") || null,
        json_ld_types: jsonLdTypes,
        internal_links: [...internal].slice(0, 40),
        internal_link_count: internal.size,
        external_link_count: external,
      });
      return out;
    },

    async fetch_robots_txt() {
      const { res, finalUrl } = await get(`${home.origin}/robots.txt`);
      const body = res.ok ? await res.text() : "";
      return {
        url: finalUrl,
        status: res.status,
        sitemaps: body
          .split("\n")
          .filter((l) => /^\s*sitemap:/i.test(l))
          .map((l) => l.replace(/^\s*sitemap:\s*/i, "").trim()),
        content: clip(body, 3000),
      };
    },

    async fetch_sitemap({ url, offset = 0 }) {
      const u = parseUrl(url);
      sameHost(u);
      const { res, finalUrl } = await get(u.href);
      if (!res.ok) throw new ToolError("http_error", `Sitemap ${finalUrl} returned HTTP ${res.status}`);
      const xml = await res.text();
      const $ = cheerio.load(xml, { xmlMode: true });
      const childMaps = $("sitemapindex > sitemap > loc").map((_, l) => text($(l).text())).get();
      if (childMaps.length) return { url: finalUrl, kind: "index", sitemaps: childMaps.slice(0, 30), count: childMaps.length };
      const urls = $("urlset > url").map((_, el) => ({
        loc: text($(el).find("loc").text()),
        lastmod: text($(el).find("lastmod").text()) || null,
      })).get();
      if (!urls.length) throw new ToolError("not_a_sitemap", `No <urlset> or <sitemapindex> found at ${finalUrl}`);
      // Show 50 URLs at a time, and say plainly when more are left.
      // Before this, models read the first 50 and called the rest "missing".
      const start = Math.max(0, Number(offset) || 0);
      const shown = urls.slice(start, start + 50);
      const out = { url: finalUrl, kind: "urlset", count: urls.length, offset: start, shown: shown.length, urls: shown };
      if (start + shown.length < urls.length) {
        out.note = `Only URLs ${start + 1}-${start + shown.length} of ${urls.length} are shown. Call again with offset ${start + shown.length} for the rest before saying a URL is missing.`;
      }
      return out;
    },

    async check_urls({ urls }) {
      if (!Array.isArray(urls) || !urls.length) throw new ToolError("bad_arguments", "urls must be a non-empty array");
      if (urls.length > 20) throw new ToolError("bad_arguments", "Check at most 20 URLs per call");
      const results = [];
      for (const raw of urls) {
        try {
          const u = parseUrl(raw);
          const { res, finalUrl, chain, ms } = await get(u.href, { method: "HEAD" });
          results.push({ url: u.href, status: res.status, final_url: finalUrl, redirects: chain.length, response_ms: ms });
        } catch (err) {
          results.push({ url: raw, error: err.code || "error", message: err.message });
        }
      }
      return { results };
    },
  };

  return { handlers, host, pagesLeft: () => pagesLeft };
}

// What the model sees. Each provider turns these into its own format.
export const toolDefinitions = [
  {
    name: "fetch_page",
    description:
      "Fetch one page of the site and return its SEO data: status, redirects, title, meta description, robots, canonical, hreflang tags with their URLs, H1, headings, word count, images without alt, JSON-LD types and internal links. Counts against the page budget.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "Full URL on the audited site" } },
      required: ["url"],
    },
  },
  {
    name: "fetch_robots_txt",
    description: "Fetch the site's robots.txt and list the sitemaps it names.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "fetch_sitemap",
    description: "Fetch an XML sitemap or sitemap index on the site and list its URLs, 50 at a time. Use offset to see the next 50.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full sitemap URL" },
        offset: { type: "integer", description: "Index of the first URL to return. Default 0." },
      },
      required: ["url"],
    },
  },
  {
    name: "check_urls",
    description: "Check up to 20 URLs with a HEAD request and return status codes and redirects. Use it to find broken links.",
    parameters: {
      type: "object",
      properties: { urls: { type: "array", items: { type: "string" }, description: "Full URLs, at most 20" } },
      required: ["urls"],
    },
  },
];
