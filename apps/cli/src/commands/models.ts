import type { Command } from 'commander';
import { formatModelRef } from '@khalid-agent/core';
import { getAgent } from '../context.js';
import { isInteractive, pickModel } from '../input.js';
import { c, formatPrice, formatTokens, out, success, table, warn } from '../ui.js';

const flag = (v: boolean | null) => (v === null ? c.dim('?') : v ? c.green('yes') : c.dim('no'));

async function listModels(provider: string | undefined, flags: { sync?: boolean; all?: boolean; search?: string }): Promise<void> {
  const agent = getAgent();
  if (flags.sync) await syncModels(provider);
  const def = agent.providers.defaultModelRef();
  const term = flags.search?.toLowerCase();
  const entries = agent.providers
    .models(provider)
    .filter(({ model }) => flags.all || model.enabled)
    .map((e) => ({ ...e, ref: formatModelRef(e.provider.name, e.model.modelId) }))
    .filter((e) => !term || e.ref.toLowerCase().includes(term));

  if (entries.length === 0) {
    out(agent.providers.list().length ? 'No models found. Try: ka models sync' : 'No providers yet. Add one with: ka provider add');
    return;
  }
  table(
    ['MODEL', 'CONTEXT', 'IN $/1M', 'OUT $/1M', 'TOOLS', 'VISION'],
    entries.map((e) => [
      (e.ref === def ? c.cyan('● ') : '  ') + (e.model.enabled ? e.ref : c.dim(`${e.ref} (disabled)`)),
      formatTokens(e.model.contextWindow),
      formatPrice(e.model.priceInput),
      formatPrice(e.model.priceOutput),
      flag(e.model.supportsTools),
      flag(e.model.supportsVision),
    ]),
  );
  out(c.dim(`\n${entries.length} models${def ? ` · ● default: ${def}` : ''}`));
}

async function syncModels(provider?: string): Promise<void> {
  const agent = getAgent();
  const targets = provider ? [agent.providers.get(provider)] : agent.providers.list().filter((p) => p.enabled);
  for (const p of targets) {
    try {
      success(`${p.name}: ${await agent.providers.syncModels(p.id)} models`);
    } catch (err) {
      warn(`${p.name}: ${(err as Error).message}`);
    }
  }
}

async function defaultModel(ref: string | undefined): Promise<void> {
  const agent = getAgent();
  if (!ref) {
    const current = agent.providers.defaultModelRef();
    if (!isInteractive()) {
      out(current ?? 'No default model set');
      return;
    }
    if (current) out(`Current default: ${c.bold(current)}`);
    ref = await pickModel(agent.providers.models().filter((e) => e.model.enabled), 'Default model');
  }
  success(`Default model: ${c.bold(agent.providers.setDefaultModel(ref).ref)}`);
}

interface AddModelFlags {
  context?: string;
  maxOutput?: string;
  priceIn?: string;
  priceOut?: string;
  tools?: boolean;
  vision?: boolean;
  reasoning?: boolean;
}

function addModel(provider: string, modelId: string, flags: AddModelFlags): void {
  const n = (v?: string) => (v === undefined ? null : Number(v));
  const model = getAgent().providers.addModel(provider, modelId, {
    contextWindow: n(flags.context),
    maxOutputTokens: n(flags.maxOutput),
    priceInput: n(flags.priceIn),
    priceOutput: n(flags.priceOut),
    supportsTools: flags.tools ?? null,
    supportsVision: flags.vision ?? null,
    supportsReasoning: flags.reasoning ?? null,
  });
  success(`Added ${formatModelRef(provider.toLowerCase(), model.modelId)}`);
}

function setEnabled(ref: string, enabled: boolean): void {
  const agent = getAgent();
  const resolved = agent.providers.resolveModel(ref);
  if (!resolved.info) throw new Error(`${resolved.ref} is not in the model list`);
  agent.store.models.setEnabled(resolved.provider.id, resolved.modelId, enabled);
  success(`${enabled ? 'Enabled' : 'Disabled'} ${resolved.ref}`);
}

export function registerModelCommands(program: Command): void {
  const cmd = program.command('models').alias('model').description('list, sync and choose models');

  cmd
    .command('list [provider]', { isDefault: true })
    .alias('ls')
    .description('list models (all providers, or one)')
    .option('-s, --search <text>', 'filter by text')
    .option('-a, --all', 'include disabled models')
    .option('--sync', 'refresh from the provider first')
    .action(listModels);

  cmd.command('sync [provider]').description("refresh model lists from providers' /models endpoint").action(syncModels);

  cmd.command('default [ref]').description('show or set the default model (<provider>/<model-id>)').action(defaultModel);

  cmd
    .command('add <provider> <model-id>')
    .description('add a model by hand (for servers without a /models endpoint)')
    .option('--context <tokens>', 'context window size')
    .option('--max-output <tokens>', 'max output tokens')
    .option('--price-in <usd>', 'USD per 1M input tokens')
    .option('--price-out <usd>', 'USD per 1M output tokens')
    .option('--tools', 'supports native tool calling')
    .option('--no-tools', 'does not support native tool calling')
    .option('--vision', 'accepts images')
    .option('--reasoning', 'emits reasoning')
    .action(addModel);

  cmd
    .command('remove <ref>')
    .alias('rm')
    .description('remove a model from the list')
    .action((ref: string) => {
      const agent = getAgent();
      const r = agent.providers.resolveModel(ref);
      agent.providers.removeModel(r.provider.id, r.modelId);
      success(`Removed ${r.ref}`);
    });

  cmd
    .command('title [ref]')
    .description('model for session titles: a ref, "off", or "default" (the model of each session)')
    .action((ref?: string) => {
      const providers = getAgent().providers;
      if (ref) providers.setTitleModel(ref === 'default' ? null : ref === 'off' ? 'off' : ref);
      const current = providers.titleModelRef();
      out(`Title model: ${c.bold(current === null ? 'default (the session model)' : current === 'off' ? 'off (first message is used)' : current)}`);
    });

  cmd.command('enable <ref>').description('show the model in lists and pickers').action((ref: string) => setEnabled(ref, true));
  cmd.command('disable <ref>').description('hide the model from lists and pickers').action((ref: string) => setEnabled(ref, false));
}
