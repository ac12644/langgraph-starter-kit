import { z } from "zod";
import { tool, type ToolRuntime } from "@langchain/core/tools";
import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import type { SwarmStateType } from "./swarm";

export interface CreateHandoffToolParams {
  /** Name of the agent (graph node) to hand the conversation to. */
  agentName: string;
  description?: string;
}

/**
 * Handoff tool for the handoffs pattern (replaces the one from
 * @langchain/langgraph-swarm, which is no longer actively maintained).
 *
 * Returns a `Command` targeting the PARENT graph: it flips `activeAgent`
 * and jumps to the target agent's node. The calling agent's last AI message
 * (the one containing this tool call) plus a ToolMessage per call are copied into
 * parent state so the conversation history stays well-formed — the agent's
 * own run ends here and never returns its state to the parent.
 */
export function createHandoffTool({ agentName, description }: CreateHandoffToolParams) {
  return tool(
    async (_, runtime: ToolRuntime<SwarmStateType>) => {
      const lastAiMessage = [...(runtime.state.messages ?? [])]
        .reverse()
        .find(AIMessage.isInstance);
      // Every tool call needs a response or providers reject the history. Calls
      // made alongside the handoff lose theirs with this agent's state, so
      // answer them here. The fixed ids let the reducer dedupe if the model
      // makes two handoffs in one turn.
      const toolMessages = (lastAiMessage?.tool_calls ?? []).map(
        ({ id = "" }) =>
          new ToolMessage({
            id: `handoff-${id}`,
            content:
              id === runtime.toolCallId
                ? `Transferred to ${agentName}`
                : `No result: the conversation was transferred to ${agentName}.`,
            tool_call_id: id,
          })
      );
      return new Command({
        goto: agentName,
        update: {
          activeAgent: agentName,
          messages: lastAiMessage ? [lastAiMessage, ...toolMessages] : [],
        },
        graph: Command.PARENT,
      });
    },
    {
      name: `transfer_to_${agentName}`,
      description: description ?? `Transfer the conversation to ${agentName}.`,
      schema: z.object({}),
    }
  );
}
