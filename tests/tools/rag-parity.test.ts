import { afterAll, describe, expect, it } from "vitest";
import { buildVectorStore, createRetrievalTool } from "../../src/tools/rag";
import type { Embeddings } from "@langchain/core/embeddings";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getPatternFiles, type Config } from "../../create-langgraph-app/create";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function createParityEmbeddings(): Embeddings {
  function embed(text: string): number[] {
    const lower = text.toLowerCase();
    if (lower.includes("zero")) return [0, 0];
    if (lower.includes("alpha")) return [1, 0];
    if (lower.includes("beta")) return [0, 1];
    return [1, 1];
  }

  return {
    embedDocuments: async (texts: string[]) => texts.map(embed),
    embedQuery: async (text: string) => embed(text),
  } as unknown as Embeddings;
}

async function loadGeneratedRag() {
  const dir = fs.mkdtempSync(path.join(repoRoot, ".tmp-rag-parity-"));
  tempDirs.push(dir);
  const ragPath = path.join(dir, "src", "tools", "rag.ts");
  fs.mkdirSync(path.dirname(ragPath), { recursive: true });

  const config: Config = { name: "parity-test", provider: "openai", patterns: ["rag"] };
  const ragFile = getPatternFiles(config).find((file) => file.path === "src/tools/rag.ts");
  if (!ragFile) throw new Error("RAG template was not generated");
  fs.writeFileSync(ragPath, ragFile.content);

  return import(`${pathToFileURL(ragPath).href}?parity=${Date.now()}`);
}

describe("RAG kit and scaffolder parity", () => {
  it("preserves and renders the same source metadata in both implementations", async () => {
    const generated = await loadGeneratedRag();
    const documents = [
      { pageContent: "alpha document", metadata: { source: "alpha.md" } },
      "beta document",
      { pageContent: "zero document", metadata: { source: "zero.md" } },
    ];
    const kitStore = await buildVectorStore(createParityEmbeddings(), documents, 1_000, 0);
    const scaffoldedStore = await generated.buildVectorStore(createParityEmbeddings(), documents, 1_000, 0);
    const expected = [
      { content: "alpha document", metadata: { source: "alpha.md" } },
      { content: "beta document", metadata: {} },
      { content: "zero document", metadata: { source: "zero.md" } },
    ];
    const kitResults = await kitStore.searchWithMetadata("alpha", 3);
    expect(kitResults.map(({ content, metadata }) => ({
      content,
      metadata: metadata.source ? { source: metadata.source } : {},
    }))).toEqual(expected);
    await expect(scaffoldedStore.searchWithMetadata("alpha", 3)).resolves.toEqual(kitResults);

    const query = { query: "alpha", k: 3 };
    const kitOutput = await createRetrievalTool(kitStore).invoke(query);
    const generatedOutput = await generated.createRetrievalTool(scaffoldedStore).invoke(query);
    expect(kitOutput).toBe("[1] (source: alpha.md) alpha document\n\n[2] beta document\n\n[3] (source: zero.md) zero document");
    expect(generatedOutput).toBe(kitOutput);
  });

  it("keeps tools backed by text-only vector stores compatible", async () => {
    const generated = await loadGeneratedRag();
    const legacyStore = { size: 1, search: async () => ["old text-only adapter"] };
    const query = { query: "legacy", k: 1 };
    await expect(createRetrievalTool(legacyStore).invoke(query)).resolves.toBe("[1] old text-only adapter");
    await expect(generated.createRetrievalTool(legacyStore).invoke(query)).resolves.toBe("[1] old text-only adapter");
  });

  it("returns identical rankings, including zero-vector documents", async () => {
    const generated = await loadGeneratedRag();
    const documents = ["zero vector document", "alpha document", "beta document"];

    const kitStore = await buildVectorStore(
      createParityEmbeddings(),
      documents,
      1_000,
      0,
    );
    const scaffoldedStore = await generated.buildVectorStore(
      createParityEmbeddings(),
      documents,
      1_000,
      0,
    );

    expect(kitStore.size).toBe(scaffoldedStore.size);
    const alphaResults = await kitStore.search("alpha", 3);
    await expect(scaffoldedStore.search("alpha", 3)).resolves.toEqual(alphaResults);
    expect(alphaResults).toEqual([
      "alpha document",
      "zero vector document",
      "beta document",
    ]);

    await expect(scaffoldedStore.search("zero", 3)).resolves.toEqual(
      await kitStore.search("zero", 3),
    );
  });
});
