import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { MemorySaver } from "@langchain/langgraph";
import { makeAgent } from "../../src/agents/factory";
import { makeSupervisor } from "../../src/agents/supervisor";
import { asApp, buildServer, type AppGraph } from "../../src/server/app";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

// Use LangGraph's actual streaming path with a deterministic local model,
// including a streamed tool call that starts the nested worker graph.
class StreamingScriptedModel extends ScriptedToolCallingModel {
  override async *_streamResponseChunks(
    messages: BaseMessage[],
    _options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun
  ): AsyncGenerator<ChatGenerationChunk> {
    const response = (await this._generate(messages)).generations[0]!.message as AIMessage;
    const text = response.text;
    const chunk = new ChatGenerationChunk({
      message: new AIMessageChunk({
        content: text,
        tool_call_chunks: response.tool_calls?.map((call, index) => ({
          name: call.name,
          id: call.id,
          args: JSON.stringify(call.args),
          index,
          type: "tool_call_chunk" as const,
        })),
      }),
      text,
    });
    yield chunk;
    await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, { chunk });
  }
}

const servers: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function readEvents(app: AppGraph) {
  const server = buildServer({ chat: app });
  servers.push(server);
  const url = await server.listen({ port: 0, host: "127.0.0.1" });
  const response = await fetch(`${url}/chat/stream`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "calculate 2 + 2" }], thread_id: "origin-test" }),
  });
  expect(response.status).toBe(200);
  return (await response.text())
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map((block) => JSON.parse(block.slice(6)));
}

describe("POST /:app/stream agent origin", () => {
  it("distinguishes identical streamed worker and supervisor answers with their actual agent names", async () => {
    const llm = new StreamingScriptedModel([
      new AIMessage({ content: "", tool_calls: [{ id: "c1", name: "math_worker", args: { task: "calculate" } }] }),
      new AIMessage("2 + 2 = 4"),
      new AIMessage("2 + 2 = 4"),
    ]);
    const worker = makeAgent({ name: "math_worker", llm, tools: [] });
    const supervisor = await makeSupervisor({
      subagents: [{ name: "math_worker", description: "Compute a result", agent: worker }],
      llm,
      supervisorName: "coordinator",
      checkpointer: new MemorySaver(),
    });
    const events = await readEvents(asApp(supervisor));
    const tokens = events.filter((event) => event.type === "token");
    // Control: the actual worker and final supervisor answers are both streamed,
    // in order. The old node label alone cannot distinguish either.
    expect(tokens.map(({ content, node }) => ({ content, node }))).toEqual([
      { content: "2 + 2 = 4", node: "model_request" },
      { content: "2 + 2 = 4", node: "model_request" },
    ]);
    expect(tokens.map(({ agent }) => agent)).toEqual(["math_worker", "coordinator"]);
    expect(events.filter((event) => event.type === "message" && event.node === "tools")).toEqual([
      { type: "message", content: "2 + 2 = 4", node: "tools", agent: "coordinator" },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", thread_id: "origin-test" });
  });

  it("preserves single agent tokens and adds that agent's name", async () => {
    const agent = makeAgent({
      name: "one_agent",
      llm: new StreamingScriptedModel([new AIMessage("answer")]),
      tools: [],
      checkpointer: new MemorySaver(),
    });
    const events = await readEvents(asApp(agent));
    expect(events.filter((event) => event.type === "token")).toEqual([
      { type: "token", content: "answer", node: "model_request", agent: "one_agent" },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", thread_id: "origin-test" });
  });

  it("does not invent an agent when the graph supplies no agent metadata", async () => {
    async function* tokens() {
      yield [new AIMessageChunk({ content: "answer" }), { langgraph_node: "custom" }];
    }
    const app = {
      async stream() { return tokens(); },
      async getState() { return { next: [], tasks: [] }; },
    } as unknown as AppGraph;
    const events = await readEvents(app);
    expect(events.filter((event) => event.type === "token")).toEqual([
      { type: "token", content: "answer", node: "custom" },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", thread_id: "origin-test" });
  });
});
