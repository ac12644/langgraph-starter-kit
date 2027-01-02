import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import type { Embeddings } from "@langchain/core/embeddings";

export type RagDocument = string | {
  pageContent: string;
  metadata?: Record<string, unknown>;
};

export interface RetrievedChunk {
  content: string;
  metadata: Record<string, unknown>;
}

// Simple in-memory vector store — no external DB required
interface StoredChunk extends RetrievedChunk {
  embedding: number[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  // A zero vector would otherwise yield NaN, which sorts unpredictably.
  return normA === 0 || normB === 0 ? 0 : dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export class InMemoryVectorStore {
  private chunks: StoredChunk[] = [];
  private embeddings: Embeddings;

  constructor(embeddings: Embeddings) {
    this.embeddings = embeddings;
  }

  async addDocuments(docs: Document[]): Promise<void> {
    const texts = docs.map((d) => d.pageContent);
    const vectors = await this.embeddings.embedDocuments(texts);
    for (let i = 0; i < docs.length; i++) {
      this.chunks.push({
        content: texts[i],
        embedding: vectors[i],
        metadata: docs[i].metadata,
      });
    }
  }

  async search(query: string, k = 4): Promise<string[]> {
    return (await this.searchWithMetadata(query, k)).map((chunk) => chunk.content);
  }

  async searchWithMetadata(query: string, k = 4): Promise<RetrievedChunk[]> {
    if (this.chunks.length === 0) return [];
    const queryVec = await this.embeddings.embedQuery(query);
    return this.chunks
      .map((chunk) => ({
        chunk,
        score: cosineSimilarity(queryVec, chunk.embedding),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(({ chunk }) => ({ content: chunk.content, metadata: { ...chunk.metadata } }));
  }

  get size(): number {
    return this.chunks.length;
  }
}

// -- RAG Pipeline --

export async function buildVectorStore(
  embeddings: Embeddings,
  documents: RagDocument[],
  chunkSize = 500,
  chunkOverlap = 100,
): Promise<InMemoryVectorStore> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize,
    chunkOverlap,
  });

  const docs: Document[] = [];
  for (const document of documents) {
    const text = typeof document === "string" ? document : document.pageContent;
    const metadata = typeof document === "string" ? {} : document.metadata ?? {};
    const chunks = await splitter.createDocuments([text], [metadata]);
    docs.push(...chunks);
  }

  const store = new InMemoryVectorStore(embeddings);
  await store.addDocuments(docs);
  return store;
}

// -- Tool Factory --

type RetrievalStore = Pick<InMemoryVectorStore, "search"> &
  Partial<Pick<InMemoryVectorStore, "searchWithMetadata">>;

export function createRetrievalTool(vectorStore: RetrievalStore) {
  return tool(
    async ({ query, k }) => {
      // Adapters using the original text-only search contract still work.
      const results: RetrievedChunk[] = vectorStore.searchWithMetadata
        ? await vectorStore.searchWithMetadata(query, k)
        : (await vectorStore.search(query, k)).map((content) => ({ content, metadata: {} }));
      if (results.length === 0) {
        return "No relevant documents found. Try rephrasing your query.";
      }
      return results
        .map(({ content, metadata }, i) => {
          const source = typeof metadata.source === "string" ? metadata.source.trim() : "";
          return source ? `[${i + 1}] (source: ${source}) ${content}` : `[${i + 1}] ${content}`;
        })
        .join("\n\n");
    },
    {
      name: "search_knowledge_base",
      description:
        "Search the knowledge base for relevant information. Use this to find context before answering questions.",
      schema: z.object({
        query: z.string().describe("The search query"),
        k: z.number().optional().default(4).describe("Number of results to return"),
      }),
    }
  );
}

// -- Sample Documents --

export const SAMPLE_DOCS: RagDocument[] = [
  {
    pageContent: `LangGraph is a framework for building stateful, multi-actor applications with LLMs.
It extends LangChain with the ability to coordinate multiple agents, manage complex
state, and implement human-in-the-loop workflows. LangGraph uses a graph-based
architecture where nodes represent computational steps and edges define the flow
between them. Key features include persistence (checkpointing), streaming support,
and the ability to create both simple chains and complex multi-agent systems.`,
    metadata: { source: "langgraph-overview" },
  },
  {
    pageContent: `The supervisor pattern in multi-agent systems uses a central coordinator (the supervisor)
to route tasks to specialized worker agents. The supervisor decides which agent should
handle each part of a task based on the agent's capabilities. This pattern is useful
when tasks require different types of expertise — for example, a math agent and a
writing agent working together. The supervisor can also aggregate results from multiple
agents before returning a final answer to the user.`,
    metadata: { source: "supervisor-pattern" },
  },
  {
    pageContent: `Retrieval-Augmented Generation (RAG) is a technique that enhances LLM responses by
first retrieving relevant documents from a knowledge base, then providing those
documents as context to the LLM. RAG helps reduce hallucinations and allows the model
to answer questions about specific, private, or up-to-date information that wasn't in
its training data. A typical RAG pipeline involves: document loading, text splitting
(chunking), embedding generation, vector storage, similarity search at query time,
and context-augmented generation.`,
    metadata: { source: "retrieval-augmented-generation" },
  },
  {
    pageContent: `The swarm pattern allows multiple agents to collaborate without a central coordinator.
Each agent can hand off tasks to other agents using transfer tools. The active agent
processes messages until it either completes the task or transfers control to another
agent. This creates a decentralized, flexible system where agents self-organize based
on the task requirements. Swarms are particularly useful for open-ended conversations
where the appropriate agent depends on the evolving context.`,
    metadata: { source: "swarm-pattern" },
  },
  {
    pageContent: `Human-in-the-loop (HITL) workflows pause agent execution at critical points to get
human approval before proceeding. This is essential for high-stakes operations like
deleting data, sending emails, or making financial transactions. In LangGraph, HITL
is implemented using the interrupt() function, which pauses the graph and stores its
state. The graph can be resumed later with a Command containing the human's decision.
This pattern ensures that dangerous or irreversible actions always have human oversight.`,
    metadata: { source: "human-in-the-loop" },
  },
  {
    pageContent: `Model Context Protocol (MCP) is an open standard that allows LLM applications to
connect to external tools and data sources through a unified interface. MCP servers
expose tools that agents can discover and use at runtime. This means you can extend
your agent's capabilities without modifying its code — just connect a new MCP server.
MCP supports both stdio transport (for local tools) and HTTP transport (for remote
services). LangChain provides the @langchain/mcp-adapters library for easy integration.`,
    metadata: { source: "model-context-protocol" },
  },
];
