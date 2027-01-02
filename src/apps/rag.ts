import { getLlm } from "../config/llm";
import { getCheckpointer } from "../config/checkpointer";
import { createEmbeddings } from "../config/embeddings";
import { makeAgent } from "../agents/factory";
import {
  buildVectorStore,
  createRetrievalTool,
  SAMPLE_DOCS,
  type InMemoryVectorStore,
  type RagDocument,
} from "../tools/rag";

let _vectorStore: InMemoryVectorStore | null = null;

/**
 * Initialize the RAG vector store with sample documents.
 * Call this before creating the RAG app. Safe to call multiple times.
 */
export async function initRagStore(
  customDocs?: RagDocument[],
): Promise<InMemoryVectorStore> {
  if (_vectorStore) return _vectorStore;

  const embeddings = await createEmbeddings();
  _vectorStore = await buildVectorStore(embeddings, customDocs ?? SAMPLE_DOCS);
  console.log(`RAG: indexed ${_vectorStore.size} chunks`);
  return _vectorStore;
}

/**
 * `vectorStore` is optional so this factory can be registered directly in
 * `langgraph.json` — LangGraph Studio calls graph factories with no vector
 * store, and initRagStore() is memoized, so passing one is just an
 * optimization for callers that already built it.
 */
export async function createRagApp(vectorStore?: InMemoryVectorStore) {
  const llm = await getLlm();
  const retrievalTool = createRetrievalTool(vectorStore ?? (await initRagStore()));

  // A single agent with a retrieval tool — no supervisor layer needed.
  return makeAgent({
    name: "rag_agent",
    llm,
    tools: [retrievalTool],
    system: [
      "You are a knowledgeable assistant with access to a knowledge base.",
      "ALWAYS search the knowledge base before answering questions.",
      "Base your answers on the retrieved documents. If the knowledge base",
      "doesn't contain relevant information, say so clearly.",
      "Cite the source name shown with each passage you use, e.g. (source: refund-policy.md).",
    ].join("\n"),
    checkpointer: await getCheckpointer(),
  });
}
