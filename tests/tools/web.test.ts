import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { webSearch, scrapeUrl } from "../../src/tools/web";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// A literal public IP, so the address check needs no DNS lookup.
const PUBLIC_URL = "https://93.184.215.14/";

describe("web tools", () => {
  describe("webSearch", () => {
    beforeEach(() => {
      vi.stubEnv("TAVILY_API_KEY", "tvly-test-key");
    });

    it("returns title, URL, and snippet for each result from Tavily", async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        Response.json({
          results: [
            {
              title: "TypeScript 6.0 Released",
              url: "https://example.com/typescript-6",
              content: "TypeScript 6.0 adds new type inference improvements.",
            },
            {
              title: "TypeScript releases on GitHub",
              url: "https://github.com/microsoft/TypeScript/releases",
              content: "All tagged TypeScript releases.",
            },
          ],
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const result = await webSearch.invoke({ query: "latest TypeScript release" });

      expect(result).toContain("1. TypeScript 6.0 Released");
      expect(result).toContain("URL: https://example.com/typescript-6");
      expect(result).toContain("TypeScript 6.0 adds new type inference improvements.");
      expect(result).toContain("2. TypeScript releases on GitHub");
      expect(result).toContain("URL: https://github.com/microsoft/TypeScript/releases");

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.tavily.com/search");
      expect(init.method).toBe("POST");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer tvly-test-key");
      expect(JSON.parse(String(init.body))).toEqual({
        query: "latest TypeScript release",
        max_results: 5,
      });
    });

    it("trims surrounding whitespace from TAVILY_API_KEY", async () => {
      vi.stubEnv("TAVILY_API_KEY", "  tvly-padded-key  ");
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ results: [] }));
      vi.stubGlobal("fetch", fetchMock);

      await webSearch.invoke({ query: "test" });

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer tvly-padded-key");
    });

    it("says search is not configured without TAVILY_API_KEY and never fetches", async () => {
      vi.stubEnv("TAVILY_API_KEY", "");
      delete process.env.TAVILY_API_KEY;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const result = await webSearch.invoke({ query: "TypeScript" });

      expect(result).toContain("not configured");
      expect(result).toContain("TAVILY_API_KEY");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("treats a whitespace-only TAVILY_API_KEY as unconfigured", async () => {
      vi.stubEnv("TAVILY_API_KEY", " \t\n ");
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const result = await webSearch.invoke({ query: "TypeScript" });

      expect(result).toContain("not configured");
      expect(result).toContain("TAVILY_API_KEY");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns fallback message when Tavily returns no results", async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ results: [] })));

      const result = await webSearch.invoke({ query: "xyznonexistent123" });
      expect(result).toContain("No results found");
    });

    it("skips malformed result entries missing a title or URL", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          Response.json({
            results: [
              { title: "Missing URL" },
              { url: "https://example.com/no-title" },
              null,
              { title: "Valid", url: "https://example.com/valid", content: "Snippet" },
            ],
          })
        )
      );

      const result = await webSearch.invoke({ query: "test" });
      expect(result).toContain("1. Valid");
      expect(result).toContain("URL: https://example.com/valid");
      expect(result).not.toContain("Missing URL");
      expect(result).not.toContain("undefined");
      expect(result).not.toContain("2.");
    });

    it("returns a readable message on HTTP 401 without throwing", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          Response.json(
            { detail: { error: "Unauthorized: missing or invalid API key." } },
            { status: 401, statusText: "Unauthorized" }
          )
        )
      );

      const result = await webSearch.invoke({ query: "TypeScript" });
      expect(result).toContain("401");
      expect(result).toContain("Unauthorized: missing or invalid API key.");
      expect(result).toContain("Check TAVILY_API_KEY");
    });

    it("includes Retry-After on HTTP 429 rate limits", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({ detail: { error: "Rate limit exceeded" } }), {
            status: 429,
            statusText: "Too Many Requests",
            headers: { "content-type": "application/json", "retry-after": "30" },
          })
        )
      );

      const result = await webSearch.invoke({ query: "TypeScript" });
      expect(result).toContain("429");
      expect(result).toContain("Rate limit exceeded");
      expect(result).toContain("Retry after 30s");
    });

    it("returns a readable message on non-JSON HTML error pages", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response("<html><body>Bad Gateway</body></html>", {
            status: 502,
            statusText: "Bad Gateway",
            headers: { "content-type": "text/html" },
          })
        )
      );

      const result = await webSearch.invoke({ query: "TypeScript" });
      expect(result).toContain("Web search failed");
      expect(result).toContain("502");
    });

    it.each([
      ["empty body", ""],
      ["HTML body", "<html><body>maintenance</body></html>"],
    ])("handles HTTP 200 with %s instead of throwing Unexpected end of JSON input", async (_label, body) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { status: 200 })));

      const result = await webSearch.invoke({ query: "LangGraph vs CrewAI" });
      expect(result).toContain("Web search failed");
      expect(result).toContain("non-JSON or empty");
    });

    it("truncates long multi-byte error bodies on code-point boundaries", async () => {
      const body = "e" + "🔍".repeat(300);
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(body, { status: 500, statusText: "Internal Server Error" }))
      );

      const result = await webSearch.invoke({ query: "TypeScript" });
      expect(result).toContain("HTTP 500");
      expect(result.endsWith("🔍...")).toBe(true);
      expect(Array.from(result).length).toBeLessThan(260);
    });

    it("returns a readable message when fetch rejects", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unreachable")));

      const result = await webSearch.invoke({ query: "TypeScript" });
      expect(result).toContain("Web search failed");
      expect(result).toContain("network unreachable");
    });
  });

  describe("scrapeUrl", () => {
    it("strips HTML and returns text", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("<html><body><h1>Hello</h1><p>World</p></body></html>"))
      );

      const result = await scrapeUrl.invoke({ url: PUBLIC_URL });
      expect(result).toContain("Hello");
      expect(result).toContain("World");
      expect(result).not.toContain("<h1>");
    });

    it("handles fetch errors gracefully", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network error")));

      const result = await scrapeUrl.invoke({ url: PUBLIC_URL });
      expect(result).toContain("Failed to fetch");
    });

    // The URL comes from the model, so a user can ask for anything.
    it.each([
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:3000/health",
      "http://localhost:3000/health",
      "http://10.0.0.5/",
      "http://192.168.1.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "file:///etc/passwd",
    ])("refuses %s without fetching it", async (url) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);

      const result = await scrapeUrl.invoke({ url });
      expect(result).toContain("Failed to fetch");
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("refuses a redirect to a private address", async () => {
      const fetchSpy = vi
        .fn()
        .mockResolvedValue(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }));
      vi.stubGlobal("fetch", fetchSpy);

      const result = await scrapeUrl.invoke({ url: PUBLIC_URL });
      expect(result).toContain("169.254.169.254 is a private address");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("stops reading a huge response", async () => {
      let pulled = 0;
      const endless = new ReadableStream({
        pull(controller) {
          pulled += 64 * 1024;
          controller.enqueue(new TextEncoder().encode("a".repeat(64 * 1024)));
        },
      });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(endless)));

      const result = await scrapeUrl.invoke({ url: PUBLIC_URL });
      expect(result).toHaveLength(4000);
      expect(pulled).toBeLessThan(2_000_000);
    });
  });
});
