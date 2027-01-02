import { describe, it, expect, vi, beforeEach } from "vitest";
import { InMemoryVectorStore, buildVectorStore, createRetrievalTool } from "../../src/tools/rag";
import type { Embeddings } from "@langchain/core/embeddings";

// Mock embeddings that return simple deterministic vectors
function createMockEmbeddings(): Embeddings {
  let callCount = 0;

  // Generate a simple vector: mostly zeros with a 1.0 at a position based on content hash
  function simpleEmbed(text: string): number[] {
    const vec = new Array(8).fill(0);
    let hash = 0;
    for (const ch of text) hash = (hash + ch.charCodeAt(0)) % 8;
    vec[hash] = 1.0;
    // Add small noise based on call count for uniqueness
    vec[(hash + 1) % 8] = 0.1 * (callCount++ % 5);
    return vec;
  }

  return {
    embedDocuments: vi.fn(async (texts: string[]) => texts.map(simpleEmbed)),
    embedQuery: vi.fn(async (text: string) => simpleEmbed(text)),
  } as unknown as Embeddings;
}

describe("InMemoryVectorStore", () => {
  let embeddings: Embeddings;

  beforeEach(() => {
    embeddings = createMockEmbeddings();
  });

  it("adds documents and reports correct size", async () => {
    const store = new InMemoryVectorStore(embeddings);
    const { Document } = await import("@langchain/core/documents");
    await store.addDocuments([
      new Document({ pageContent: "hello world" }),
      new Document({ pageContent: "foo bar" }),
    ]);
    expect(store.size).toBe(2);
  });

  it("returns empty array when searching empty store", async () => {
    const store = new InMemoryVectorStore(embeddings);
    const results = await store.search("test");
    expect(results).toEqual([]);
  });

  it("returns results sorted by relevance", async () => {
    const store = new InMemoryVectorStore(embeddings);
    const { Document } = await import("@langchain/core/documents");
    await store.addDocuments([
      new Document({ pageContent: "cats are great pets" }),
      new Document({ pageContent: "dogs love walks" }),
      new Document({ pageContent: "cats purr when happy" }),
    ]);
    const results = await store.search("cats", 2);
    expect(results).toHaveLength(2);
  });

  it("returns chunk metadata without changing the existing text-only search", async () => {
    const store = new InMemoryVectorStore(embeddings);
    const { Document } = await import("@langchain/core/documents");
    await store.addDocuments([
      new Document({ pageContent: "Refunds are available within 30 days.", metadata: { source: "refund-policy.md", section: 1 } }),
    ]);

    await expect(store.search("refunds")).resolves.toEqual(["Refunds are available within 30 days."]);
    await expect(store.searchWithMetadata("refunds")).resolves.toEqual([
      { content: "Refunds are available within 30 days.", metadata: { source: "refund-policy.md", section: 1 } },
    ]);
  });

  it("ranks zero-vector documents at a stable zero score", async () => {
    const zeroVectorEmbeddings = {
      embedDocuments: vi.fn(async () => [[0, 0], [1, 0]]),
      embedQuery: vi.fn(async () => [1, 0]),
    } as unknown as Embeddings;
    const store = new InMemoryVectorStore(zeroVectorEmbeddings);
    const { Document } = await import("@langchain/core/documents");

    await store.addDocuments([
      new Document({ pageContent: "zero vector" }),
      new Document({ pageContent: "matching vector" }),
    ]);

    await expect(store.search("query", 2)).resolves.toEqual([
      "matching vector",
      "zero vector",
    ]);
  });
});

describe("buildVectorStore", () => {
  it("splits and indexes documents", async () => {
    const embeddings = createMockEmbeddings();
    const store = await buildVectorStore(
      embeddings,
      ["This is a short test document."],
      50,
      10
    );
    expect(store.size).toBeGreaterThanOrEqual(1);
  });

  it("preserves sources on every chunk and accepts plain strings alongside labeled documents", async () => {
    const embeddings = {
      embedDocuments: async (texts: string[]) => texts.map(() => [1]),
      embedQuery: async () => [1],
    } as unknown as Embeddings;

    const store = await buildVectorStore(embeddings, [
      { pageContent: "alpha bravo charlie delta echo foxtrot golf hotel", metadata: { source: "policy.md" } },
      "legacy document",
    ], 20, 0);
    const results = await store.searchWithMetadata("policy", store.size);
    expect(results.length).toBeGreaterThan(2);
    expect(results.at(-1)?.content).toBe("legacy document");
    expect(results.at(-1)?.metadata.source).toBeUndefined();
    expect(results.slice(0, -1).every((r) => r.metadata.source === "policy.md")).toBe(true);
  });
});

describe("createRetrievalTool", () => {
  it("creates a tool with correct name", async () => {
    const embeddings = createMockEmbeddings();
    const store = new InMemoryVectorStore(embeddings);
    const tool = createRetrievalTool(store);
    expect(tool.name).toBe("search_knowledge_base");
  });

  it("shows named sources beside passages and keeps unlabeled text readable", async () => {
    const embeddings = {
      embedDocuments: async (texts: string[]) => texts.map(() => [1]),
      embedQuery: async () => [1],
    } as unknown as Embeddings;
    const store = await buildVectorStore(embeddings, [
      { pageContent: "30-day refund window", metadata: { source: "refund-policy.md", internal: "not a citation" } },
      "unlabeled note",
      { pageContent: "blank label", metadata: { source: " " } },
      { pageContent: "non-text label", metadata: { source: 42 } },
      { pageContent: "no metadata" },
    ]);
    const result = await createRetrievalTool(store).invoke({ query: "refund", k: 5 });
    expect(result).toBe([
      "[1] (source: refund-policy.md) 30-day refund window",
      "[2] unlabeled note",
      "[3] blank label",
      "[4] non-text label",
      "[5] no metadata",
    ].join("\n\n"));
  });

  it("returns no-results message for empty store", async () => {
    const embeddings = createMockEmbeddings();
    const store = new InMemoryVectorStore(embeddings);
    const tool = createRetrievalTool(store);
    const result = await tool.invoke({ query: "anything", k: 4 });
    expect(result).toContain("No relevant documents found");
  });
});
