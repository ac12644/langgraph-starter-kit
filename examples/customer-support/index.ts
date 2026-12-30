/**
 * A support conversation that spans several turns and pauses for approval.
 *
 * The `npm run dev` demo sends one message. This shows the two things that
 * actually matter in production: memory across turns on a thread, and a
 * human-in-the-loop interrupt you resume later.
 *
 *   npx tsx examples/customer-support/index.ts
 */
import "../../src/config/env";
import { Command } from "@langchain/langgraph";
import { createSupportApp } from "../../src/apps/support";

// One thread id = one conversation. Reuse it and the agent remembers; change it
// and you get a clean slate. customer_id is who is signed in: your app sets it, so
// typing another customer's ID in the chat gets nobody anywhere.
const THREAD = { configurable: { thread_id: "support-example", customer_id: "C-1002" } };

/** What humanInTheLoopMiddleware pauses with: one entry per tool call. */
interface PendingInterrupt {
  id: string;
  value: { actionRequests: { name: string; description?: string }[] };
}

/** getState's generics don't narrow here; this is the slice we actually read. */
interface PausedState {
  tasks?: { interrupts?: PendingInterrupt[] }[];
}

function lastText(messages: { text: string }[]): string {
  return messages.at(-1)?.text ?? "";
}

async function main() {
  const app = await createSupportApp();

  // --- Turn 1: an ordinary question ---
  console.log("\n> Hi, where is my order?");
  let result = await app.invoke(
    { messages: [{ role: "user", content: "Hi, where is my order?" }] },
    THREAD,
  );
  console.log(lastText(result.messages));

  // --- Turn 2: no order id or item this time; it has to remember ---
  console.log("\n> I ordered it by mistake. Please refund it.");
  result = await app.invoke(
    { messages: [{ role: "user", content: "I ordered it by mistake. Please refund it." }] },
    THREAD,
  );

  // Refunds, returns and escalations wait for approval, which pauses the whole graph.
  const state = (await app.getState(THREAD)) as PausedState;
  const interrupts = (state.tasks ?? []).flatMap((t) => t.interrupts ?? []);

  if (interrupts.length === 0) {
    console.log(lastText(result.messages));
    console.log("\n(No approval was requested this run — models vary in when they escalate.)");
    return;
  }

  // --- Paused: this is where a real app would notify a human ---
  console.log("\n--- PAUSED, waiting for a human ---");
  for (const i of interrupts) {
    for (const action of i.value.actionRequests) console.log(`  ${action.description ?? action.name}`);
  }

  // --- Approve everything. { type: "reject" } would flow back just as cleanly. ---
  // Each interrupt is answered by id, with one decision per action it lists.
  console.log("\n--- Approving ---");
  const decisions = Object.fromEntries(
    interrupts.map((i) => [i.id, { decisions: i.value.actionRequests.map(() => ({ type: "approve" })) }]),
  );
  const resumed = await app.invoke(new Command({ resume: decisions }), THREAD);
  console.log(lastText(resumed.messages));

  console.log("\nThe whole graph paused mid-tool-call and picked up exactly where it");
  console.log("left off — state came from the checkpointer, not from replaying.");
}

main().catch((err) => {
  console.error("Example failed:", err);
  process.exit(1);
});
