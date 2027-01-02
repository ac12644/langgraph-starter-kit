import { afterEach, expect, it, vi } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { ScriptedToolCallingModel } from "../helpers/scripted-model";

// Dummy key: tests never hit a real provider.
vi.stubEnv("OPENAI_API_KEY", "test");

type Reply = (messages: BaseMessage[], call: number) => AIMessage;
let supervisor: Reply;
let researcher: Reply;
let calls = { supervisor: 0, researcher: 0 };

/** Answers as whichever agent is asking, so both can loop independently. */
class RoleModel extends ScriptedToolCallingModel {
  override async _generate(messages: BaseMessage[]) {
    const role = messages[0].text.includes("coordinate a research team") ? "supervisor" : "researcher";
    const reply = role === "supervisor" ? supervisor : researcher;
    return { generations: [{ message: reply(messages, ++calls[role]), text: "" }] };
  }
}

vi.mock("../../src/config/llm", () => ({ getLlm: async () => new RoleModel([]) }));

const { createResearcherApp } = await import("../../src/apps/researcher");

const savedTavilyKey = process.env.TAVILY_API_KEY;

afterEach(() => {
  calls = { supervisor: 0, researcher: 0 };
  vi.unstubAllGlobals();
  if (savedTavilyKey === undefined) delete process.env.TAVILY_API_KEY;
  else process.env.TAVILY_API_KEY = savedTavilyKey;
});

const callTool = (id: string, name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: "", tool_calls: [{ id, name, args }] });
const ask = async (thread_id: string) =>
  (await createResearcherApp()).invoke(
    { messages: [{ role: "user", content: "research" }] },
    { configurable: { thread_id } }
  );

it("ends cleanly at 20 calls when the supervisor keeps delegating", async () => {
  supervisor = (_, n) => callTool(`s${n}`, "researcher", { task: "again" });
  researcher = () => new AIMessage("notes");

  const result = await ask("supervisor-loop");
  expect(calls.supervisor).toBe(20);
  expect(result.messages.at(-1)?.text).toContain("limit");
});

it("returns the researcher's findings when it keeps searching", async () => {
  process.env.TAVILY_API_KEY = "tvly-test";
  const fetchMock = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          results: [{ title: "Fact", url: "https://example.com/fact", content: "a fact" }],
        })
      )
  );
  vi.stubGlobal("fetch", fetchMock);
  supervisor = (_, n) => (n === 1 ? callTool("s1", "researcher", { task: "x" }) : new AIMessage("report"));
  // Searches until a call is refused, then writes up what it found.
  researcher = (messages, n) =>
    (messages.at(-1) as { status?: string }).status === "error"
      ? new AIMessage("findings: a fact")
      : callTool(`r${n}`, "web_search", { query: "x" });

  const result = await ask("researcher-loop");
  expect(fetchMock).toHaveBeenCalledTimes(10);
  expect(result.messages.find((m) => m.getType() === "tool")?.text).toBe("findings: a fact");
  expect(result.messages.at(-1)?.text).toBe("report");
});
