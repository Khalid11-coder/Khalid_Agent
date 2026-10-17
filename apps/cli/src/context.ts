import { KhalidAgent } from '@khalid-agent/core';

let agent: KhalidAgent | undefined;

/** Lazily opens the shared application instance (database + services). */
export function getAgent(): KhalidAgent {
  // KA_NATIVE_BINDING: set by the desktop app's ka.cmd launcher, which runs this CLI on Electron's runtime.
  agent ??= KhalidAgent.open({ nativeBinding: process.env.KA_NATIVE_BINDING || undefined });
  return agent;
}

export function closeAgent(): void {
  agent?.close();
  agent = undefined;
}

/** Closes the app and waits for MCP server processes to stop. */
export async function disposeAgent(): Promise<void> {
  const a = agent;
  agent = undefined;
  await a?.dispose();
}
