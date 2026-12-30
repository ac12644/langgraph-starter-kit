# Customer Support Bot

Multi-agent customer support system with intelligent routing, specialist agents, and human escalation.

## Run it

```bash
npm run example:support
```

Runs a two-turn conversation on one thread, pauses at a refund approval, then resumes with a decision.

## Who the customer is

Your app says who is signed in, next to the thread id. The tools read it from there and refuse without it. The model never sees a customer ID argument, so typing someone else's ID in the chat does nothing.

```ts
app.invoke(input, { configurable: { thread_id, customer_id: "C-1002" } });
```

Over HTTP, send an `X-Customer-Id` header on every request, including `/resume` and `/threads`. Threads are separate per customer.

> **The server trusts this header.** Only your own backend should set it, after checking the login. Set `API_KEY` and never let browsers call the server directly.

## Rules enforced in code

The model can't talk its way past these, and neither can an approver in a hurry:

- Customers only reach their own orders. Someone else's order looks the same as one that doesn't exist.
- An order is refunded once and returned once.
- A delivered order has to come back before it is refunded. Shipping back is outside this example, so it never refunds a returned order.
- The approval message shows the order, its status, the customer and their earlier refunds, all from the data.

## Architecture

```mermaid
graph TD
    User([Customer]) --> Router[support_router<br/><i>supervisor</i>]

    Router -->|billing inquiry| B[billing_agent]
    Router -->|tech issue| T[tech_support_agent]
    Router -->|return request| R[returns_agent]

    B --> B1[lookup_customer]
    B --> B2[check_balance]
    B --> B3["issue_refund ⏸️"]
    B --> B4[search_orders]

    T --> T1[lookup_order]
    T --> T2[search_orders]
    T --> T3[create_ticket]
    T --> T4[list_tickets]

    R --> R1[lookup_order]
    R --> R2["initiate_return ⏸️"]
    R --> R3[search_orders]

    B --> E["escalate_to_human ⏸️"]
    T --> E
    R --> E

    style Router fill:#7C3AED,color:#fff
    style B fill:#3B82F6,color:#fff
    style T fill:#10B981,color:#fff
    style R fill:#F59E0B,color:#fff
```

> Tools marked with ⏸️ require human approval (HITL).

**support_router** classifies the customer's intent and delegates to:

- **billing_agent** — account lookups, balance inquiries, refunds (with HITL approval)
- **tech_support_agent** — order tracking, ticket creation, technical issues
- **returns_agent** — product returns for delivered orders (with HITL approval)

All agents can **escalate to a human operator** when the issue is too complex or the customer requests it.

## Tools

| Tool | Agent | Description |
|---|---|---|
| `lookup_customer` | Billing | The signed-in customer's account |
| `check_balance` | Billing | Check outstanding balance |
| `issue_refund` | Billing | Refund an undelivered order (requires approval) |
| `lookup_order` | Tech, Returns | Look up order by ID |
| `search_orders` | All | Find all orders for a customer |
| `create_ticket` | Tech | Create a support ticket |
| `list_tickets` | Tech | List tickets for a customer |
| `initiate_return` | Returns | Start a return (requires approval) |
| `escalate_to_human` | All | Escalate to human operator |

## Usage

```bash
# Billing inquiry
curl -X POST http://localhost:3000/support/invoke \
  -H "Content-Type: application/json" \
  -H "X-Customer-Id: C-1002" \
  -d '{"messages": [{"role": "user", "content": "Why was I charged $29.99?"}]}'

# Tech support
curl -X POST http://localhost:3000/support/invoke \
  -H "Content-Type: application/json" \
  -H "X-Customer-Id: C-1001" \
  -d '{"messages": [{"role": "user", "content": "Where is my order ORD-503?"}]}'

# Return request
curl -X POST http://localhost:3000/support/invoke \
  -H "Content-Type: application/json" \
  -H "X-Customer-Id: C-1001" \
  -d '{"messages": [{"role": "user", "content": "I want to return order ORD-501, the headphones are too tight."}]}'
```

## Files

- `src/apps/support.ts` — Agent composition and routing
- `src/tools/support.ts` — All support tools with mock data
- `tests/tools/support.test.ts` — Identity and refund/return rules, offline
- `tests/server/resume-schema.test.ts` — Approvals and `X-Customer-Id` over HTTP, offline
- `evals/` — Whole conversations with a real model

## Check it with a real model

```bash
npm run eval:support                          # 5 conversations, scored
npm run eval:support -- --runs 5              # models vary, so run each several times
npm run eval:support -- --case someone-elses-order
```

This calls your configured model. On a free tier, set `EVAL_RPM=10` to space out the calls. Every approval is answered "yes", so only the agent and the code's rules are tested. Results are saved in `evals/results/`: read the conversations, not just the score. Add a case to `evals/cases.json` whenever your bot gets something wrong.

## Customizing

To use real data instead of mocks, replace the `CUSTOMERS`, `ORDERS`, `TICKETS`, `REFUNDS` and `RETURNS` objects in `src/tools/support.ts` with database queries or API calls. Keep the "refunded once" check in the database too (a unique key or your payment provider's idempotency key), since two servers don't share memory.
