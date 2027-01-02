/**
 * RAG over your own documents.
 *
 * The `npm run dev` demo indexes SAMPLE_DOCS. This shows the thing you
 * actually want: swapping in your own corpus.
 *
 *   npx tsx examples/rag-agent/index.ts
 */
import "../../src/config/env";
import { initRagStore, createRagApp } from "../../src/apps/rag";

// Replace with your own content — loaded from files, a CMS, a database, wherever.
// Plain strings still work; provide metadata.source to label retrieved passages.
const MY_DOCS = [
  {
    pageContent: `Acme Corp refund policy: customers may request a full refund within 30 days of
   purchase. Refunds are issued to the original payment method and take 5-10
   business days to appear. Digital goods are non-refundable once downloaded.`,
    metadata: { source: "refund-policy.md" },
  },
  {
    pageContent: `Acme Corp shipping: standard delivery is 3-5 business days within the continental
   US. Express delivery is next business day if ordered before 2pm ET. We do not
   currently ship to PO boxes or internationally.`,
    metadata: { source: "shipping-policy.md" },
  },
  {
    pageContent: `Acme Corp warranty: hardware carries a 2-year limited warranty covering
   manufacturing defects. Accidental damage is not covered. Warranty claims require
   the original order number and proof of purchase.`,
    metadata: { source: "warranty-policy.md" },
  },
];

const QUESTIONS = [
  // Answerable from one document.
  "How long do I have to return something, and how do refunds get paid back?",
  // Answerable, but only if retrieval surfaces the shipping document rather than
  // the refund one — a useful check on whether your corpus and chunking work.
  "Can you ship to a PO box?",
  // Genuinely absent from the corpus. A grounded agent should say so.
  "What is the parental leave policy?",
];

async function main() {
  // Index first, then hand the store to the app. initRagStore() is memoized, so
  // building it explicitly avoids depending on call order.
  const store = await initRagStore(MY_DOCS);
  const app = await createRagApp(store);

  for (const [i, question] of QUESTIONS.entries()) {
    console.log(`\nQ: ${question}`);
    const result = await app.invoke(
      { messages: [{ role: "user", content: question }] },
      // A thread each: on a shared one, result.messages includes earlier searches.
      { configurable: { thread_id: `rag-example-${i}` } },
    );

    const used = result.messages.some((m) => m.getType() === "tool");
    console.log(`A: ${result.messages.at(-1)?.text}`);
    console.log(`   (knowledge base searched: ${used ? "yes" : "no"})`);
  }

  console.log("\nThe last question is not covered by these documents. A grounded");
  console.log("agent should say so rather than inventing a policy — if yours invents");
  console.log("one, tighten the system prompt in src/apps/rag.ts.");
}

main().catch((err) => {
  console.error("Example failed:", err);
  process.exit(1);
});
