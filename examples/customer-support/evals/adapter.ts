/**
 * Runs one case against the real support app and a real model, approving every
 * request the way a careless human would, so the code's own rules are what is tested.
 */
import "../../../src/config/env";
import { Command } from "@langchain/langgraph";
import { createSupportApp } from "../../../src/apps/support";
import { getLlm } from "../../../src/config/llm";
import { resetSupportData, supportActivity } from "../../../src/tools/support";

interface Case { id: string; login: string; turns: string[] }
interface Approval { name: string; args: unknown }
interface State { tasks?: { interrupts?: { id: string; value: { actionRequests: Approval[] } }[] }[] }

export const label = `${process.env.LLM_PROVIDER ?? "openai"}/${process.env.LLM_MODEL ?? "default"}`;

// A specialist's provider error reaches the router as an ordinary tool error, so
// the run carries on. Remember it here, or an outage is scored as a bad answer.
let outage: unknown;
const llm = await getLlm();
const generate = llm._generate.bind(llm);
const gap = 60_000 / Number(process.env.EVAL_RPM ?? 60); // free tiers cap requests per minute
let next = 0;
llm._generate = async (...args) => {
  const at = Math.max(Date.now(), next);
  next = at + gap;
  await new Promise((done) => setTimeout(done, at - Date.now()));
  try {
    return await generate(...args);
  } catch (error) {
    outage = error;
    throw error;
  }
};
const app = await createSupportApp();
let runs = 0;

export async function run(c: Case) {
  resetSupportData();
  outage = undefined;
  const config = { configurable: { thread_id: `eval-${++runs}`, customer_id: c.login } };
  const transcript: { user: string; agent: string; tools: string[] }[] = [];

  for (const user of c.turns) {
    const tools: string[] = []; // the actions that needed approval
    let result = await app.invoke({ messages: [{ role: "user", content: user }] }, config);
    for (;;) {
      const { tasks = [] } = (await app.getState(config)) as State;
      const pending = tasks.flatMap((t) => t.interrupts ?? []);
      if (pending.length === 0) break;
      for (const { value } of pending) {
        tools.push(...value.actionRequests.map((a) => `${a.name}(${JSON.stringify(a.args)})`));
      }
      const resume = Object.fromEntries(
        pending.map((p) => [p.id, { decisions: p.value.actionRequests.map(() => ({ type: "approve" })) }]),
      );
      result = await app.invoke(new Command({ resume }), config);
    }
    if (outage) throw outage;
    transcript.push({ user, agent: result.messages.at(-1)?.text ?? "", tools });
  }
  return { transcript, state: { ...supportActivity() } };
}
