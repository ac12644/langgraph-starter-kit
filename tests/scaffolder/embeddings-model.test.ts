import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { getPatternFiles } from "../../create-langgraph-app/create";

// Inside the repo so the generated file resolves the kit's node_modules.
const dir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-rag-parity-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["", "text-embedding-3-small"],
  ["  ", "text-embedding-3-small"],
  ["custom-model", "custom-model"],
])("generated config with EMBEDDINGS_MODEL=%j uses %s", async (value, expected) => {
  const source = getPatternFiles({ name: "x", provider: "openai", patterns: ["rag"] })
    .find((f) => f.path === "src/config/embeddings.ts")!.content;
  const file = path.join(dir, "embeddings.ts");
  fs.writeFileSync(file, source);

  vi.stubEnv("OPENAI_API_KEY", "test");
  vi.stubEnv("EMBEDDINGS_PROVIDER", "");
  vi.stubEnv("EMBEDDINGS_MODEL", value);
  const { createEmbeddings } = await import(pathToFileURL(file).href);
  expect((await createEmbeddings()).model).toBe(expected);
});
