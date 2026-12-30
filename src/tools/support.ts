import { z } from "zod";
import { tool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { HumanInTheLoopMiddlewareConfig } from "langchain";

// -- Mock Data --

const CUSTOMERS: Record<string, { name: string; email: string; plan: string; balance: number }> = {
  "C-1001": { name: "Alice Johnson", email: "alice@example.com", plan: "Pro", balance: 0 },
  "C-1002": { name: "Bob Smith", email: "bob@example.com", plan: "Free", balance: 29.99 },
  "C-1003": { name: "Charlie Lee", email: "charlie@example.com", plan: "Enterprise", balance: 0 },
};

const ORDERS: Record<string, { customerId: string; item: string; status: string; total: number }> = {
  "ORD-501": { customerId: "C-1001", item: "Wireless Headphones", status: "delivered", total: 79.99 },
  "ORD-502": { customerId: "C-1002", item: "USB-C Hub", status: "shipped", total: 34.99 },
  "ORD-503": { customerId: "C-1001", item: "Mechanical Keyboard", status: "processing", total: 149.99 },
  "ORD-504": { customerId: "C-1003", item: "Monitor Stand", status: "delivered", total: 59.99 },
};

const TICKETS: { id: string; customerId: string; issue: string; status: string }[] = [
  { id: "TK-001", customerId: "C-1002", issue: "Cannot login to dashboard", status: "open" },
  { id: "TK-002", customerId: "C-1001", issue: "Billing charge mismatch", status: "open" },
];
const SEED_TICKETS = [...TICKETS];

/** Order ids already refunded / with a return started. */
const REFUNDS = new Set<string>();
const RETURNS = new Set<string>();

/** For tests and evals: what the tools have done so far. */
export const supportActivity = () => ({
  refunds: [...REFUNDS],
  returns: [...RETURNS],
  newTickets: TICKETS.length - SEED_TICKETS.length,
});

/** For tests and evals: back to the starting data. */
export function resetSupportData(): void {
  REFUNDS.clear();
  RETURNS.clear();
  TICKETS.splice(0, TICKETS.length, ...SEED_TICKETS);
}

// -- Who is asking --

const NOT_SIGNED_IN =
  "No customer is signed in, so account data is unavailable. Ask them to sign in; an ID typed in the chat is not proof.";

/**
 * The signed-in customer, from `configurable.customer_id`. Your app sets it, like
 * `thread_id`. It is never a tool argument: the model fills those in from the chat,
 * so anyone could type another customer's ID.
 */
function signedIn(config?: { configurable?: Record<string, unknown> }): string | undefined {
  const id = config?.configurable?.customer_id;
  return typeof id === "string" && Object.hasOwn(CUSTOMERS, id) ? id : undefined;
}

/** Runs a tool for the signed-in customer, or explains that nobody is signed in. */
const forCustomer =
  <Args>(run: (customerId: string, args: Args) => string) =>
  async (args: Args, config?: RunnableConfig) => {
    const customerId = signedIn(config);
    return customerId ? run(customerId, args) : NOT_SIGNED_IN;
  };

// -- Rules --

/** Someone else's order gets the same answer as one that doesn't exist. */
const findOrder = (customerId: string, orderId: string) =>
  Object.hasOwn(ORDERS, orderId) && ORDERS[orderId].customerId === customerId ? ORDERS[orderId] : undefined;

const notFound = (orderId: string) => `Order "${orderId}" not found on this customer's account.`;

/** Why this refund can't go ahead, or undefined when it can. */
function refundProblem(customerId: string, orderId: string): string | undefined {
  const order = findOrder(customerId, orderId);
  if (!order) return notFound(orderId);
  if (REFUNDS.has(orderId)) return `Order ${orderId} was already refunded. Nothing more was paid.`;
  if (order.status === "delivered") {
    return `Cannot refund ${orderId} yet: it was delivered, so it has to be returned first. Offer a return.`;
  }
}

/** Why this return can't go ahead, or undefined when it can. */
function returnProblem(customerId: string, orderId: string): string | undefined {
  const order = findOrder(customerId, orderId);
  if (!order) return notFound(orderId);
  if (RETURNS.has(orderId)) return `A return was already started for order ${orderId}. No second one was created.`;
  if (order.status !== "delivered") {
    return `Cannot initiate return — order ${orderId} status is "${order.status}" (must be "delivered").`;
  }
}

/** An order plus what is allowed next, worked out here because models guess it wrong. */
const orderView = (customerId: string, orderId: string) => ({
  orderId,
  ...ORDERS[orderId],
  refund: refundProblem(customerId, orderId) ?? "Can be refunded now, no return needed.",
  return: returnProblem(customerId, orderId) ?? "Can be returned now.",
});

// -- Billing Tools --

export const lookupCustomer = tool(
  forCustomer((customerId) => JSON.stringify({ customerId, ...CUSTOMERS[customerId] })),
  {
    name: "lookup_customer",
    description: "Look up the signed-in customer's account details",
    schema: z.object({}),
  }
);

export const checkBalance = tool(
  forCustomer((customerId) => {
    const { name, balance } = CUSTOMERS[customerId];
    return balance === 0
      ? `${name} has no outstanding balance.`
      : `${name} has an outstanding balance of $${balance.toFixed(2)}.`;
  }),
  {
    name: "check_balance",
    description: "Check the signed-in customer's billing balance",
    schema: z.object({}),
  }
);

export const issueRefund = tool(
  // Checked again here, not only before approval: things can change while a run is paused.
  forCustomer((customerId, { orderId }: { orderId: string; reason: string }) => {
    const problem = refundProblem(customerId, orderId);
    if (problem) return problem;
    REFUNDS.add(orderId);
    const { item, total } = ORDERS[orderId];
    return `Refund of $${total.toFixed(2)} issued for order ${orderId} (${item}).`;
  }),
  {
    name: "issue_refund",
    description: "Issue a full refund for an order that hasn't been delivered. Requires human approval.",
    schema: z.object({
      orderId: z.string().describe("Order ID to refund"),
      reason: z.string().describe("The customer's reason, or \"not given\". Don't ask for one."),
    }),
  }
);

// -- Tech Support Tools --

export const lookupOrder = tool(
  forCustomer((customerId, { orderId }: { orderId: string }) => {
    return findOrder(customerId, orderId) ? JSON.stringify(orderView(customerId, orderId)) : notFound(orderId);
  }),
  {
    name: "lookup_order",
    description: "Look up one of the customer's orders by order ID",
    schema: z.object({ orderId: z.string().describe("Order ID (e.g. ORD-501)") }),
  }
);

export const searchOrders = tool(
  forCustomer((customerId) => {
    const orders = Object.keys(ORDERS)
      .filter((id) => ORDERS[id].customerId === customerId)
      .map((id) => orderView(customerId, id));
    return orders.length ? JSON.stringify(orders) : "This customer has no orders.";
  }),
  {
    name: "search_orders",
    description: "List all of the customer's orders. Use it to find an order ID from a description.",
    schema: z.object({}),
  }
);

export const createTicket = tool(
  forCustomer((customerId, { issue }: { issue: string }) => {
    const id = `TK-${String(TICKETS.length + 1).padStart(3, "0")}`;
    TICKETS.push({ id, customerId, issue, status: "open" });
    return `Support ticket ${id} created for customer ${customerId}: "${issue}"`;
  }),
  {
    name: "create_ticket",
    description: "Create a new support ticket for a customer issue",
    schema: z.object({ issue: z.string().describe("Description of the issue") }),
  }
);

export const listTickets = tool(
  forCustomer((customerId) => {
    const tickets = TICKETS.filter((t) => t.customerId === customerId);
    return tickets.length ? JSON.stringify(tickets) : "This customer has no tickets.";
  }),
  {
    name: "list_tickets",
    description: "List all of the customer's support tickets",
    schema: z.object({}),
  }
);

// -- Returns Tools --

export const initiateReturn = tool(
  forCustomer((customerId, { orderId }: { orderId: string; reason: string }) => {
    const problem = returnProblem(customerId, orderId);
    if (problem) return problem;
    RETURNS.add(orderId);
    return `Return initiated for order ${orderId} (${ORDERS[orderId].item}). Customer will receive a shipping label via email.`;
  }),
  {
    name: "initiate_return",
    description: "Initiate a product return for a delivered order. Requires approval.",
    schema: z.object({
      orderId: z.string(),
      reason: z.string().describe("The customer's reason, or \"not given\". Don't ask for one."),
    }),
  }
);

// -- Escalation Tool --

export const escalateToHuman = tool(
  forCustomer((customerId, _args: { reason: string }) =>
    `Escalation accepted. A human agent will take over for customer ${customerId}.`),
  {
    name: "escalate_to_human",
    description: "Escalate the conversation to a human support agent when the issue is too complex or the customer requests it",
    schema: z.object({
      reason: z.string().describe("Why this needs human attention"),
    }),
  }
);

// -- Approvals --

const approveOrReject: ("approve" | "reject")[] = ["approve", "reject"];

/** What the approver needs to decide, from the data rather than from the model. */
function describeOrder(customerId: string, orderId: string): string {
  const { item, status, total } = ORDERS[orderId];
  const others = Object.keys(ORDERS).filter((id) => ORDERS[id].customerId === customerId && REFUNDS.has(id));
  return (
    `order ${orderId} (${item}, $${total.toFixed(2)}, ${status}) for ${CUSTOMERS[customerId].name} (${customerId})? ` +
    `Earlier refunds: ${others.join(", ") || "none"}.`
  );
}

/**
 * Which support tools wait for a human, for humanInTheLoopMiddleware. The
 * middleware pauses after the model picks its tool calls and asks about all of
 * them in one interrupt, so a turn with two refunds asks about both together.
 *
 * `when` skips the question when the tool would refuse anyway (nobody signed in,
 * not their order, already refunded); the tool then explains why.
 */
export const SUPPORT_APPROVALS: NonNullable<HumanInTheLoopMiddlewareConfig["interruptOn"]> = {
  issue_refund: {
    allowedDecisions: approveOrReject,
    when: ({ toolCall, runtime }) => {
      const customerId = signedIn(runtime);
      return customerId !== undefined && !refundProblem(customerId, toolCall.args.orderId);
    },
    description: ({ args }, _state, runtime) =>
      `Refund ${describeOrder(signedIn(runtime)!, args.orderId)} Reason: ${args.reason}`,
  },
  initiate_return: {
    allowedDecisions: approveOrReject,
    when: ({ toolCall, runtime }) => {
      const customerId = signedIn(runtime);
      return customerId !== undefined && !returnProblem(customerId, toolCall.args.orderId);
    },
    description: ({ args }, _state, runtime) =>
      `Approve return of ${describeOrder(signedIn(runtime)!, args.orderId)} Reason: ${args.reason}`,
  },
  escalate_to_human: {
    allowedDecisions: approveOrReject,
    when: ({ runtime }) => signedIn(runtime) !== undefined,
    description: ({ args }, _state, runtime) =>
      `Escalate to a human operator? Customer: ${signedIn(runtime)}. Reason: ${args.reason}`,
  },
};
