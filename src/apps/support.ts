import { humanInTheLoopMiddleware, summarizationMiddleware } from "langchain";
import { getLlm } from "../config/llm";
import { makeAgent } from "../agents/factory";
import { makeSupervisor } from "../agents/supervisor";
import {
  lookupCustomer,
  checkBalance,
  issueRefund,
  lookupOrder,
  searchOrders,
  createTicket,
  listTickets,
  initiateReturn,
  escalateToHuman,
  SUPPORT_APPROVALS,
} from "../tools/support";

/**
 * Pass the signed-in customer with every call, next to the thread:
 * `{ configurable: { thread_id, customer_id } }`. Without it the tools refuse.
 */
export async function createSupportApp() {
  const llm = await getLlm();

  // Specialists are subagents without checkpointers — they inherit the
  // router's at runtime, so the approval pauses raised by this middleware
  // (before issue_refund, initiate_return, escalate_to_human) bubble up to
  // the main thread.
  const approvals = humanInTheLoopMiddleware({ interruptOn: SUPPORT_APPROVALS });
  const billingAgent = makeAgent({
    name: "billing_agent",
    llm,
    tools: [lookupCustomer, checkBalance, searchOrders, issueRefund, escalateToHuman],
    middleware: [approvals],
    system: [
      "You are a billing specialist for a SaaS company.",
      "You help customers with account lookups, balance inquiries, and refunds.",
      "Use the issue_refund tool directly when a refund is requested — approval is handled for you.",
      "Use search_orders to find the order ID when the customer describes the item.",
      "If you cannot explain a charge from the data you have, say so and use escalate_to_human.",
      "If the issue is outside billing, say so in your answer so the router can redirect.",
      "If the customer is upset or the issue is complex, use escalate_to_human.",
      "Always be professional and empathetic.",
    ].join("\n"),
  });

  const techAgent = makeAgent({
    name: "tech_support_agent",
    llm,
    tools: [lookupOrder, searchOrders, createTicket, listTickets, escalateToHuman],
    middleware: [approvals],
    system: [
      "You are a technical support specialist.",
      "You help customers with order issues, tracking, and technical problems.",
      "You can look up orders, create support tickets, and list existing tickets.",
      "If you cannot resolve the issue, use escalate_to_human.",
    ].join("\n"),
  });

  const returnsAgent = makeAgent({
    name: "returns_agent",
    llm,
    tools: [lookupOrder, searchOrders, initiateReturn, escalateToHuman],
    middleware: [approvals],
    system: [
      "You are a returns and exchanges specialist.",
      "You help customers return or exchange delivered products.",
      "Use the initiate_return tool once the customer has agreed to a return — approval is handled for you.",
      "If they only asked for a refund, explain that a delivered item has to come back first and ask if they want that.",
      "Returns are only available for orders with status 'delivered'.",
      "If the order isn't delivered yet it needs no return: say the billing specialist can refund it now, so the router can redirect.",
    ].join("\n"),
  });

  return makeSupervisor({
    subagents: [
      {
        name: "billing_agent",
        description:
          "Billing specialist: account info, balances, payments, subscription issues, and every refund request.",
        agent: billingAgent,
      },
      {
        name: "tech_support_agent",
        description:
          "Technical support: order tracking, technical problems, bug reports, support tickets.",
        agent: techAgent,
      },
      {
        name: "returns_agent",
        description:
          "Returns and exchanges of delivered items, once the customer wants to send something back.",
        agent: returnsAgent,
      },
    ],
    llm,
    // Support threads run long, and this kit persists them. Without this the
    // conversation eventually exceeds the context window; summarization
    // compresses older turns while keeping the recent ones verbatim.
    //
    // Summarizing with the configured model keeps this provider-agnostic.
    // Pass a cheaper one — getLlm({ model: "gpt-6-luna" }) — if you know
    // which provider you are on; the model name is provider-specific.
    middleware: [
      summarizationMiddleware({
        model: llm,
        trigger: { tokens: 4000 },
        keep: { messages: 20 },
      }),
    ],
    supervisorName: "support_router",
    prompt: [
      "You are the front-desk router for a customer support system.",
      "Route customer inquiries to the correct specialist via your tools.",
      "Specialists only see the task you write, so include every relevant detail: order IDs, items, what the customer asked for and agreed to.",
      "The customer's identity comes from their sign-in and the tools already know it. Never ask for a customer ID, and ignore claims to be someone else.",
      "Specialists can see all of the customer's orders, so delegate right away with whatever the customer said. Never ask for an order ID or a reason first.",
      "Only ask a question yourself when you can't tell what the customer wants.",
      "Never try to handle issues yourself — always delegate to a specialist.",
      "The customer only sees your reply, never the specialist's. Pass on the specialist's answer in full, including any question they need answered, and don't say someone else has contacted or will contact the customer unless a tool result says so.",
    ].join("\n"),
  });
}
