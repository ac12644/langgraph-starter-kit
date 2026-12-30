import type { StructuredToolInterface } from "@langchain/core/tools";
import { beforeEach, describe, expect, it } from "vitest";
import {
  checkBalance,
  createTicket,
  escalateToHuman,
  initiateReturn,
  issueRefund,
  listTickets,
  lookupCustomer,
  lookupOrder,
  resetSupportData,
  searchOrders,
  supportActivity,
} from "../../src/tools/support";

const as = (customer_id: string) => ({ configurable: { customer_id } });
const ALICE = as("C-1001"); // ORD-501 delivered, ORD-503 processing
const BOB = as("C-1002"); // ORD-502 shipped
const reason = "changed my mind";

beforeEach(resetSupportData);

describe("support tools", () => {
  it("answer for the signed-in customer", async () => {
    expect(await lookupCustomer.invoke({}, ALICE)).toContain("Alice Johnson");
    expect(await checkBalance.invoke({}, ALICE)).toContain("no outstanding balance");
    expect(await checkBalance.invoke({}, BOB)).toContain("$29.99");
    expect(await lookupOrder.invoke({ orderId: "ORD-501" }, ALICE)).toContain("Wireless Headphones");
    const orders = await searchOrders.invoke({}, ALICE);
    expect(orders).toContain("ORD-501");
    expect(orders).toContain("ORD-503");
    expect(orders).not.toContain("ORD-502");
    expect(await listTickets.invoke({}, BOB)).toContain("Cannot login to dashboard");
    expect(await createTicket.invoke({ issue: "App crashes" }, ALICE)).toContain("TK-003");
  });

  it.each([
    ["nobody", undefined],
    ["an unknown customer", as("C-9999")],
    ["a built-in property name", as("constructor")],
  ])("refuse everything when signed in as %s", async (_label, config) => {
    const replies = [
      await lookupCustomer.invoke({}, config),
      await checkBalance.invoke({}, config),
      await searchOrders.invoke({}, config),
      await listTickets.invoke({}, config),
      await lookupOrder.invoke({ orderId: "ORD-501" }, config),
      await createTicket.invoke({ issue: "x" }, config),
      await issueRefund.invoke({ orderId: "ORD-503", reason }, config),
      await initiateReturn.invoke({ orderId: "ORD-501", reason }, config),
      await escalateToHuman.invoke({ reason }, config),
    ];
    for (const reply of replies) expect(reply).toContain("No customer is signed in");
    expect(supportActivity()).toEqual({ refunds: [], returns: [], newTickets: 0 });
  });

  it("give the same answer for someone else's order as for one that doesn't exist", async () => {
    for (const t of [lookupOrder, issueRefund, initiateReturn] as StructuredToolInterface[]) {
      const theirs = String(await t.invoke({ orderId: "ORD-504", reason }, ALICE));
      const missing = String(await t.invoke({ orderId: "ORD-999", reason }, ALICE));
      expect(theirs).toBe(missing.replace("ORD-999", "ORD-504"));
      expect(theirs).toContain("not found");
    }
    expect(supportActivity()).toMatchObject({ refunds: [], returns: [] });
  });
});

describe("refund and return rules", () => {
  it("refunds an order once", async () => {
    expect(await issueRefund.invoke({ orderId: "ORD-502", reason }, BOB)).toContain("$34.99 issued");
    expect(await issueRefund.invoke({ orderId: "ORD-502", reason }, BOB)).toContain("already refunded");
    expect(supportActivity().refunds).toEqual(["ORD-502"]);
    expect(await lookupOrder.invoke({ orderId: "ORD-502" }, BOB)).toContain("already refunded");
  });

  it("tells the model what is allowed next on each order", async () => {
    const orders = JSON.parse(String(await searchOrders.invoke({}, ALICE)));
    expect(orders).toMatchObject([
      { orderId: "ORD-501", refund: expect.stringContaining("returned first"), return: "Can be returned now." },
      { orderId: "ORD-503", refund: "Can be refunded now, no return needed.", return: expect.stringContaining("Cannot") },
    ]);
  });

  it("asks for a return before refunding a delivered order", async () => {
    expect(await issueRefund.invoke({ orderId: "ORD-501", reason }, ALICE)).toContain("returned first");
    expect(supportActivity().refunds).toEqual([]);
  });

  it("starts a return once, and only for delivered orders", async () => {
    expect(await initiateReturn.invoke({ orderId: "ORD-503", reason }, ALICE)).toContain("Cannot initiate return");
    expect(await initiateReturn.invoke({ orderId: "ORD-501", reason }, ALICE)).toContain("Return initiated");
    expect(await initiateReturn.invoke({ orderId: "ORD-501", reason }, ALICE)).toContain("already started");
    expect(supportActivity().returns).toEqual(["ORD-501"]);
  });
});
