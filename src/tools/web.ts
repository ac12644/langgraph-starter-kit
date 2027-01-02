import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1_000_000;
const MAX_REDIRECTS = 5;
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const MAX_SEARCH_RESULTS = 5;
const MAX_ERROR_DETAIL_CHARS = 200;

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function errorExcerpt(data: Record<string, unknown> | null, raw: string): string {
  const detail = data?.detail;
  const candidates = [
    detail !== null && typeof detail === "object"
      ? (detail as Record<string, unknown>).error
      : undefined,
    detail,
    data?.error,
    data?.message,
  ];
  const found = candidates.find(
    (value): value is string => typeof value === "string" && value.trim().length > 0
  );
  const compact = (found ?? raw).replace(/\s+/g, " ").trim();
  const chars = Array.from(compact);
  return chars.length > MAX_ERROR_DETAIL_CHARS
    ? `${chars.slice(0, MAX_ERROR_DETAIL_CHARS).join("")}...`
    : compact;
}

export const webSearch = tool(
  async ({ query }) => {
    const apiKey = process.env.TAVILY_API_KEY?.trim();
    if (!apiKey) {
      return (
        "Web search is not configured: TAVILY_API_KEY is not set. " +
        "Add TAVILY_API_KEY to your .env file (free tier at https://tavily.com) to enable web_search."
      );
    }

    try {
      const res = await fetch(TAVILY_SEARCH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ query, max_results: MAX_SEARCH_RESULTS }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      // Proxies and error pages can return empty or non-JSON bodies, so avoid res.json() throwing.
      const raw = await readCapped(res, MAX_BYTES);
      const data = parseJsonObject(raw);

      if (!res.ok) {
        const status = res.statusText ? `${res.status} ${res.statusText}` : String(res.status);
        const detail = errorExcerpt(data, raw);
        let hint = "";
        if (res.status === 401 || res.status === 403) {
          hint = " Check TAVILY_API_KEY in .env.";
        } else if (res.status === 429 && res.headers.get("retry-after")) {
          hint = ` Retry after ${res.headers.get("retry-after")}s.`;
        }
        return `Web search failed (HTTP ${status})${detail ? `: ${detail}` : ""}${hint}`;
      }

      if (!data) {
        return `Web search failed: Tavily returned a non-JSON or empty response (HTTP ${res.status}).`;
      }

      const items = Array.isArray(data.results) ? data.results : [];
      const results: string[] = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const { title, url, content } = item as Record<string, unknown>;
        if (typeof title !== "string" || !title.trim()) continue;
        if (typeof url !== "string" || !url.trim()) continue;
        const snippet = typeof content === "string" ? content.trim() : "";
        results.push(
          snippet
            ? `${results.length + 1}. ${title.trim()}\nURL: ${url.trim()}\n${snippet}`
            : `${results.length + 1}. ${title.trim()}\nURL: ${url.trim()}`
        );
      }

      return results.length > 0
        ? results.join("\n\n")
        : `No results found for "${query}". Try rephrasing.`;
    } catch (err) {
      return `Web search failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  {
    name: "web_search",
    description:
      "Search the web for current information and return titles, URLs, and snippets (via Tavily; requires TAVILY_API_KEY)",
    schema: z.object({
      query: z.string().describe("The search query"),
    }),
  }
);

/**
 * Addresses scrape_url must never reach. The URL comes from the model, and
 * the model takes it from the user, so without this anyone who can talk to
 * the researcher can read the cloud metadata endpoint (169.254.169.254) or
 * services on the server's private network.
 */
const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, includes cloud metadata
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  PRIVATE.addSubnet(net, prefix, "ipv4");
}
// IPv4-mapped IPv6 (::ffff:127.0.0.1) needs no rule: BlockList checks it
// against the IPv4 subnets above.
for (const [net, prefix] of [
  ["::", 127], // unspecified and loopback
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
] as const) {
  PRIVATE.addSubnet(net, prefix, "ipv6");
}

/**
 * Throws unless the URL is http(s) and its host resolves only to public
 * addresses.
 *
 * fetch resolves the name again, so a host that changes its DNS answer
 * between this check and the request (DNS rebinding) can still get through.
 * Pin the checked address with a custom undici dispatcher if that matters.
 */
async function assertPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("only http and https URLs are allowed");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true });
  for (const { address, family } of addresses) {
    if (PRIVATE.check(address, family === 6 ? "ipv6" : "ipv4")) {
      throw new Error(`${url.hostname} is a private address`);
    }
  }
}

/** Reads at most `max` bytes of the body, then stops the download. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => {});
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, max));
}

/** fetch with the address check applied to the URL and to every redirect. */
async function fetchPublic(raw: string): Promise<Response> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = new URL(raw);
  for (let redirects = 0; ; redirects++) {
    await assertPublicUrl(url);
    const res = await fetch(url, {
      headers: { "User-Agent": "LangGraph-Starter-Kit/1.0" },
      redirect: "manual",
      signal,
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      if (redirects >= MAX_REDIRECTS) throw new Error("too many redirects");
      url = new URL(location, url);
      continue;
    }
    return res;
  }
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&([a-z]+|#\d+|#[xX][\da-fA-F]+);/g, (match, name: string) => {
    if (!name.startsWith("#")) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : match;
    const code = Number(name.slice(1).replace(/^[xX]/, "0x"));
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
    return String.fromCodePoint(code);
  });
}

export const scrapeUrl = tool(
  async ({ url }) => {
    try {
      const res = await fetchPublic(url);
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const format = /^application\/(?:[^/\s]+\+)?(json|xml)$/.exec(type)?.[1];
      if (!res.ok || (type && !type.startsWith("text/") && !format)) {
        await res.body?.cancel().catch(() => {});
        throw new Error(res.ok ? `unsupported content type: ${type.slice(0, 80)}` : `HTTP ${res.status}`);
      }

      const body = await readCapped(res, MAX_BYTES);
      // Some servers omit Content-Type even for ordinary text pages.
      if (!type && (body.startsWith("%PDF-") || body.includes("\0"))) {
        throw new Error("unsupported content type");
      }
      if (format === "json") return body.slice(0, 4000);
      // Decode after stripping tags so escaped markup stays visible.
      const text = body
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ");
      return decodeEntities(text).replace(/\s+/g, " ").trim().slice(0, 4000);
    } catch (err) {
      return `Failed to fetch ${url}: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  {
    name: "scrape_url",
    description: "Fetch and extract text content from a public http(s) URL",
    schema: z.object({
      url: z.string().url().describe("The URL to scrape"),
    }),
  }
);
