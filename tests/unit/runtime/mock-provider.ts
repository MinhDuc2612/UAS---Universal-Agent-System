/**
 * UAS — Mock inference engine for agent-loop tests (M4).
 *
 * A deterministic `InferenceEngine` that returns queued `ChatResponse`s. Lets
 * the agent loop run headless with no network and no live keys.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  UasId,
} from '../../../src/intelligence/providers/interface.js';

let callCounter = 0;
export function resetCallCounter(): void {
  callCounter = 0;
}
export function callCount(): number {
  return callCounter;
}

export interface MockProviderOptions {
  /** Model id to echo back. */
  readonly model?: UasId;
  /** Queued responses, returned FIFO. */
  readonly responses: ChatResponse[];
  /** Records every request for assertions. */
  readonly onCall?: (request: ChatRequest, index: number) => void;
}

export function mockProvider(options: MockProviderOptions) {
  let idx = 0;
  return {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      callCounter += 1;
      options.onCall?.(request, idx);
      const response = options.responses[idx];
      idx += 1;
      if (response === undefined) throw new Error('mockProvider: no response queued');
      return response;
    },
  };
}

/** Build a text-only assistant response. */
export function textResponse(text: string, model = 'mock-model'): ChatResponse {
  const content: ContentBlock[] = [{ type: 'text', text }];
  return {
    model,
    content,
    stopReason: 'end',
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

/** Build an assistant response with a single tool call. */
export function toolCallResponse(
  id: UasId,
  name: string,
  input: Record<string, unknown>,
  model = 'mock-model'
): ChatResponse {
  const content: ContentBlock[] = [{ type: 'toolCall', id, name, input }];
  return {
    model,
    content,
    stopReason: 'toolCall',
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

/** Helper to assert a request carried a system message first. */
export function firstMessage(request: ChatRequest): ChatMessage | undefined {
  return request.messages[0];
}
