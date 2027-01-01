import { expect, it } from "vitest";
import { getPatternFiles } from "../../create-langgraph-app/create";

/** The generated server needs the same guard as the kit's (tests/server/one-run-per-thread.test.ts). */
it("generated invoke, stream and resume each claim the thread and release it", () => {
  const server = getPatternFiles({ name: "app", provider: "openai", patterns: ["hitl"] }).find(
    (f) => f.path === "src/server.ts"
  )!.content;
  expect(server.match(/const release = claimThread\(req\.params\.app, thread_id\);/g)).toHaveLength(3);
  expect(server.match(/finally \{\s*release\(\);/g)).toHaveLength(3);
});
