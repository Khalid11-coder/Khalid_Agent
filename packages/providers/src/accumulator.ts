import type { AssistantMessage, FinishReason, ProviderState, StreamEvent, ToolCall, Usage } from '@khalid-agent/shared';
import { mergeContinuation } from './continuation.js';

/** Folds a stream of events into the final assistant message. */
export class MessageAccumulator {
  text = '';
  reasoning = '';
  usage: Usage | undefined;
  finishReason: FinishReason | undefined;
  private readonly toolCalls = new Map<number, { id?: string; name: string; args: string }>();
  private providerState: ProviderState | undefined;
  private readonly toolState = new Map<number, ProviderState>();

  push(event: StreamEvent): void {
    switch (event.type) {
      case 'provider_state': {
        if (!event.scope) break;
        if (event.message) this.providerState = { scope: event.scope, fields: mergeContinuation(this.providerState?.fields ?? {}, event.message) };
        for (const call of event.toolCalls ?? []) {
          this.toolState.set(call.index, { scope: event.scope, fields: mergeContinuation(this.toolState.get(call.index)?.fields ?? {}, call.fields) });
        }
        break;
      }
      case 'text':
        this.text += event.delta;
        break;
      case 'reasoning':
        this.reasoning += event.delta;
        break;
      case 'tool_call_delta': {
        const call = this.toolCalls.get(event.index) ?? { name: '', args: '' };
        if (event.id) call.id = event.id;
        if (event.name) call.name += event.name;
        if (event.argumentsDelta) call.args += event.argumentsDelta;
        this.toolCalls.set(event.index, call);
        break;
      }
      case 'usage':
        this.usage = event.usage;
        break;
      case 'finish':
        this.finishReason = event.reason;
        break;
    }
  }

  /** True when the model produced nothing the user would see or the agent could act on. */
  get isEmpty(): boolean {
    return this.text === '' && this.reasoning === '' && this.toolCalls.size === 0;
  }

  toMessage(): AssistantMessage {
    const toolCalls: ToolCall[] = [...this.toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, c]) => ({ id: c.id ?? `call_${index}`, type: 'function', function: { name: c.name, arguments: c.args || '{}' },
        ...(this.toolState.has(index) ? { providerState: this.toolState.get(index)! } : {}),
      }));
    const message: AssistantMessage = { role: 'assistant', content: this.text || (toolCalls.length ? null : '') };
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (this.reasoning) message.reasoning = this.reasoning;
    if (this.providerState) message.providerState = this.providerState;
    return message;
  }
}
