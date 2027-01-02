import "./config/env";
import { Command } from "@langchain/langgraph";
import type { BaseMessage } from "@langchain/core/messages";
import type { DynamicStructuredTool } from "@langchain/core/tools";
import { loadMcpTools } from "./tools/mcp";
import { closeCheckpointer } from "./config/checkpointer";
import { createSwarmApp } from "./apps/swarm";
import { createSupervisorApp } from "./apps/supervisor";
import { createInterruptApp } from "./apps/interrupt";
import { createAnalystApp } from "./apps/analyst";
import { createResearcherApp } from "./apps/researcher";
import { createRagApp } from "./apps/rag";
import { createSupportApp } from "./apps/support";

function lastContent(messages: BaseMessage[]): string {
  const last = messages.at(-1);
  if (!last) return "(no response)";
  return last.text;
}

interface TaskState {
  next?: string[];
  tasks?: Array<{ interrupts?: Array<{ value?: { actionRequests?: { description?: string }[] } }> }>;
}

async function runDemo(name: string, fn: () => Promise<void>): Promise<void> {
  console.log(`\n=== ${name} ===`);
  try {
    await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${name} failed: ${msg}`);
  }
}

async function runDemos(mcpTools: DynamicStructuredTool[]): Promise<void> {
  const swarmApp = await createSwarmApp(mcpTools);
  const supervisorApp = await createSupervisorApp(mcpTools);
  const interruptApp = await createInterruptApp();
  const analystApp = await createAnalystApp();
  const researcherApp = await createResearcherApp();
  const supportApp = await createSupportApp();

  // -- Supervisor --
  await runDemo("Supervisor Demo", async () => {
    const result = await supervisorApp.invoke(
      { messages: [{ role: "user", content: "sum 10 and 15, then write a one-line summary" }] },
      { configurable: { thread_id: "supervisor-demo" } }
    );
    console.log("supervisor:", lastContent(result.messages));
  });

  // -- Swarm --
  await runDemo("Swarm Demo", async () => {
    const result = await swarmApp.invoke(
      { messages: [{ role: "user", content: "add 5 and 7" }] },
      { configurable: { thread_id: "swarm-demo" } }
    );
    console.log("swarm:", lastContent(result.messages));
  });

  // -- Structured Output --
  await runDemo("Structured Output Demo", async () => {
    const result = await analystApp.invoke(
      {
        messages: [{
          role: "user",
          content: "Analyze: Our Q4 revenue grew 25% YoY, but customer churn increased by 8%.",
        }],
      },
      { configurable: { thread_id: "analyst-demo" } }
    );
    const structured = (result as Record<string, unknown>).structuredResponse;
    console.log("analyst:", structured ? JSON.stringify(structured) : lastContent(result.messages));
  });

  // -- RAG --
  // Built inside runDemo: RAG needs an embeddings provider, and providers
  // without one (anthropic, groq, deepseek) fall back to OpenAI. If that key
  // is missing this must fail as a single demo, not take down the whole run.
  await runDemo("RAG Demo", async () => {
    const ragApp = await createRagApp();
    const result = await ragApp.invoke(
      {
        messages: [{
          role: "user",
          content: "What is the supervisor pattern and how does it differ from swarm?",
        }],
      },
      { configurable: { thread_id: "rag-demo" } }
    );
    console.log("rag:", lastContent(result.messages));
  });

  // -- Research Agent --
  await runDemo("Research Agent Demo", async () => {
    const result = await researcherApp.invoke(
      {
        messages: [{
          role: "user",
          content: "Research the latest developments in LangGraph and multi-agent systems. Give me a brief summary.",
        }],
      },
      { configurable: { thread_id: "research-demo" } }
    );
    console.log("researcher:", lastContent(result.messages));
  });

  // -- Customer Support --
  await runDemo("Customer Support Demo", async () => {
    const result = await supportApp.invoke(
      {
        messages: [{
          role: "user",
          content: "Hi, where is my order, and how much do I owe you?",
        }],
      },
      { configurable: { thread_id: "support-demo", customer_id: "C-1002" } }
    );
    console.log("support:", lastContent(result.messages));
  });

  // -- Human-in-the-Loop --
  await runDemo("Human-in-the-Loop Demo", async () => {
    const hitlCfg = { configurable: { thread_id: "hitl-demo" } };

    await interruptApp.invoke(
      { messages: [{ role: "user", content: "delete record rec_2" }] },
      hitlCfg
    );

    const state = await interruptApp.getState(hitlCfg) as TaskState;
    const pendingSteps = state.next ?? [];

    if (pendingSteps.length > 0) {
      console.log("interrupt: Graph paused, waiting for approval...");

      const interrupts = (state.tasks ?? []).flatMap((t) => t.interrupts ?? []);
      for (const i of interrupts) {
        for (const action of i.value?.actionRequests ?? []) {
          console.log("interrupt: Approval needed:", action.description);
        }
      }

      console.log("interrupt: Approving...");
      const resumed = await interruptApp.invoke(
        new Command({ resume: { decisions: [{ type: "approve" }] } }),
        hitlCfg
      );
      console.log("interrupt:", lastContent(resumed.messages));
    }
  });
}

async function run(): Promise<void> {
  const { tools: mcpTools, client: mcpClient } = await loadMcpTools();
  try {
    await runDemos(mcpTools);
  } finally {
    // Close both resources even if app creation or one of the cleanups fails.
    try {
      await mcpClient?.close();
    } finally {
      await closeCheckpointer();
    }
  }
}

await run().catch((err: unknown) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
