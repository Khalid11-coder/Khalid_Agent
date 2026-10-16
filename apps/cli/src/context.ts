import { KhalidAgent } from '@khalid-agent/core';

let agent: KhalidAgent | undefined;

/** Lazily opens the shared application instance (database + services). */
export function getAgent(): KhalidAgent {
  agent ??= KhalidAgent.open();
  return agent;
}

export function closeAgent(): void {
  agent?.close();
  agent = undefined;
}
