import { createMiddleware, modelCallLimitMiddleware, ToolMessage } from "langchain";
import { getLlm } from "../config/llm";
import { webSearch, scrapeUrl } from "../tools/web";
import { makeAgent } from "../agents/factory";
import { makeSupervisor } from "../agents/supervisor";

const MAX_LOOKUPS = 10;

/**
 * Refuses lookups past MAX_LOOKUPS so the model writes up what it has.
 *
 * Not toolCallLimitMiddleware: when it blocks every call in a turn, langchain
 * 1.5 ends the agent there, and the supervisor gets the limit notice instead
 * of the findings. Calls made in one turn are counted together, so the last
 * turn can go slightly over.
 */
const lookupLimit = createMiddleware({
  name: "LookupLimit",
  wrapToolCall: (request, handler) => {
    const done = request.state.messages.filter(ToolMessage.isInstance).length;
    if (done < MAX_LOOKUPS) return handler(request);
    return new ToolMessage({
      content: "Lookup limit reached. Answer now with the findings you have.",
      tool_call_id: request.toolCall.id ?? "",
      name: request.toolCall.name,
      status: "error",
    });
  },
});

export async function createResearcherApp() {
  const llm = await getLlm();

  const researcher = makeAgent({
    name: "researcher",
    llm,
    tools: [webSearch, scrapeUrl],
    // It searches, reads, and re-searches, so a vague prompt can loop it. The
    // model call limit is the backstop if it ignores the refusals.
    middleware: [
      lookupLimit,
      modelCallLimitMiddleware({ runLimit: 20, exitBehavior: "end" }),
    ],
    system: [
      "You are a research specialist. You search the web to find accurate, up-to-date information.",
      "Always cite your sources. Search multiple queries if the first one doesn't give good results.",
      "When asked to research a topic, be thorough — search for different angles.",
    ].join("\n"),
  });

  const writer = makeAgent({
    name: "writer",
    llm,
    tools: [],
    system: [
      "You are an expert writer. You take research notes and produce clear, well-structured reports.",
      "Use markdown formatting. Include headers, bullet points, and bold key findings.",
      "Always end with a Sources section listing where the information came from.",
    ].join("\n"),
  });

  const app = await makeSupervisor({
    subagents: [
      {
        name: "researcher",
        description:
          "Research a topic on the web and return findings with sources.",
        agent: researcher,
      },
      {
        name: "writer",
        description:
          "Turn research notes into a polished markdown report. Pass the full findings in the task.",
        agent: writer,
      },
    ],
    llm,
    // Stops endless delegation. `end` returns the conversation so far instead
    // of throwing away the run.
    middleware: [
      modelCallLimitMiddleware({ runLimit: 20, exitBehavior: "end" }),
    ],
    supervisorName: "research_supervisor",
    prompt:
      "You coordinate a research team. Delegate research tasks to the researcher first, " +
      "then pass the findings to the writer for a polished report. " +
      "Only respond to the user once the writer has produced the final report.",
  });

  // LangGraph's default of 25 steps throws after ~6 supervisor calls, long
  // before the 20-call limit above can end the run cleanly.
  return app.withConfig({ recursionLimit: 100 });
}
