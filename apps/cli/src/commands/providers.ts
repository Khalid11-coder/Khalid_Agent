import type { Command } from 'commander';
import type { ProviderOptions } from '@khalid-agent/shared';
import { PROVIDER_PRESETS, findPreset, type ProviderPreset } from '@khalid-agent/providers';
import { describeSecretRef } from '@khalid-agent/storage';
import { getAgent } from '../context.js';
import { ask, askSecret, choose, confirm, isInteractive, pickModel } from '../input.js';
import { c, formatDuration, info, out, success, table, warn } from '../ui.js';

interface KeyFlags {
  /** `--key <value>` → string, bare `--key` → true (prompt), `--no-key` → false. */
  key?: string | boolean;
  keyEnv?: string;
}

interface AddFlags extends KeyFlags {
  preset?: string;
  name?: string;
  url?: string;
  header: string[];
  streamUsage: boolean;
  sync: boolean;
}

interface UpdateFlags extends KeyFlags {
  name?: string;
  url?: string;
  header: string[];
  enable?: boolean;
  disable?: boolean;
  streamUsage?: boolean;
  timeout?: string;
  retries?: string;
}

const collect = (value: string, previous: string[]) => [...previous, value];

function parseHeaders(pairs: string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    const colon = pair.indexOf(':');
    const at = eq > 0 ? eq : colon;
    if (at <= 0) throw new Error(`Header must look like Name=value (got "${pair}")`);
    headers[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return headers;
}

/** Turns the key flags (or an interactive prompt) into { apiKey } / { apiKeyEnv } / {} (no key). */
async function resolveKey(flags: KeyFlags, preset: ProviderPreset | undefined): Promise<{ apiKey?: string; apiKeyEnv?: string }> {
  if (flags.keyEnv) return { apiKeyEnv: flags.keyEnv };
  if (flags.key === false) return {};
  if (typeof flags.key === 'string') return { apiKey: flags.key };

  const envName = preset?.apiKeyEnv;
  if (envName && process.env[envName] && (!isInteractive() || (await confirm(`Use the key from $${envName}?`, true)))) {
    return { apiKeyEnv: envName };
  }
  if (!isInteractive()) {
    if (preset?.requiresKey) warn('No API key given (use --key, --key-env or run interactively).');
    return {};
  }
  if (preset?.local && flags.key !== true) return {};
  const entered = await askSecret(`API key ${c.dim('(empty = none, or env:VAR_NAME)')}`);
  if (entered.startsWith('env:')) return { apiKeyEnv: entered.slice(4) };
  return entered ? { apiKey: entered } : {};
}

async function addProvider(flags: AddFlags): Promise<void> {
  const agent = getAgent();
  let preset = flags.preset ? findPreset(flags.preset) : undefined;
  if (flags.preset && !preset) throw new Error(`Unknown preset "${flags.preset}". See: ka provider presets`);

  if (!preset && !flags.url) {
    if (!isInteractive()) throw new Error('Pass --url <base-url> (or --preset <id>)');
    const custom = { id: '', label: 'Custom OpenAI-compatible endpoint', baseUrl: '', requiresKey: false } satisfies ProviderPreset;
    const picked = await choose('Provider', [...PROVIDER_PRESETS, custom], (p) => `${p.label}${p.baseUrl ? c.dim(`  ${p.baseUrl}`) : ''}`);
    preset = picked.id ? picked : undefined;
  }

  const takenNames = new Set(agent.providers.list().map((p) => p.name));
  let suggested = preset?.id ?? '';
  for (let i = 2; suggested && takenNames.has(suggested); i++) suggested = `${preset!.id}-${i}`;

  const name = flags.name ?? (isInteractive() ? await ask('Name', suggested) : suggested);
  if (!name) throw new Error('Pass --name <name>');
  const baseUrl = flags.url ?? preset?.baseUrl ?? (await ask('Base URL (e.g. https://api.example.com/v1)'));
  const key = await resolveKey(flags, preset);

  const options: ProviderOptions = {};
  if (!flags.streamUsage) options.streamUsage = false;
  const provider = agent.providers.add({ name, baseUrl, headers: parseHeaders(flags.header), options, ...key });
  success(`Added provider ${c.bold(provider.name)} → ${provider.baseUrl}`);

  if (!flags.sync) return;
  try {
    const started = Date.now();
    const count = await agent.providers.syncModels(provider.name);
    success(`Connected in ${formatDuration(Date.now() - started)} — ${count} models available`);
  } catch (err) {
    warn(`Could not list models: ${(err as Error).message}`);
    info(`The provider was saved. Fix it with "ka provider update ${provider.name}", or add models by hand with "ka models add ${provider.name} <model-id>".`);
    return;
  }

  if (!agent.providers.defaultModelRef()) {
    const entries = agent.providers.models(provider.name);
    if (entries.length && isInteractive()) {
      const ref = await pickModel(entries, 'Default model');
      success(`Default model: ${c.bold(agent.providers.setDefaultModel(ref).ref)}`);
    } else {
      info(`Choose a default model with: ka models default ${provider.name}/<model-id>`);
    }
  }
}

function listProviders(): void {
  const agent = getAgent();
  const providers = agent.providers.list();
  if (providers.length === 0) {
    out('No providers yet. Add one with: ka provider add');
    return;
  }
  const def = agent.providers.defaultModelRef();
  table(
    ['NAME', 'BASE URL', 'KEY', 'MODELS', 'STATUS'],
    providers.map((p) => [
      def?.startsWith(`${p.name}/`) ? c.bold(c.cyan(p.name)) : p.name,
      p.baseUrl,
      describeSecretRef(p.apiKeyRef),
      String(agent.store.models.count(p.id)),
      p.enabled ? c.green('enabled') : c.dim('disabled'),
    ]),
  );
  if (def) info(`\nDefault model: ${def}`);
}

async function updateProvider(nameArg: string, flags: UpdateFlags): Promise<void> {
  const agent = getAgent();
  const current = agent.providers.get(nameArg);
  const key = flags.key !== undefined || flags.keyEnv ? await resolveKey({ ...flags, key: flags.key ?? true }, undefined) : undefined;
  const options: ProviderOptions = {};
  if (flags.streamUsage !== undefined) options.streamUsage = flags.streamUsage;
  if (flags.timeout) options.timeoutMs = Number(flags.timeout);
  if (flags.retries) options.maxRetries = Number(flags.retries);

  const updated = agent.providers.update(current.id, {
    name: flags.name,
    baseUrl: flags.url,
    headers: flags.header.length ? { ...current.headers, ...parseHeaders(flags.header) } : undefined,
    options: Object.keys(options).length ? options : undefined,
    enabled: flags.enable ? true : flags.disable ? false : undefined,
    clearKey: flags.key === false,
    ...(key ?? {}),
  });
  success(`Updated ${c.bold(updated.name)}`);
}

async function testProvider(name: string): Promise<void> {
  const result = await getAgent().providers.test(name);
  if (result.ok) success(`${name}: OK in ${formatDuration(result.latencyMs)} — ${result.modelCount} models`);
  else throw new Error(`${name}: ${result.error}`);
}

async function removeProvider(name: string, flags: { yes?: boolean }): Promise<void> {
  const agent = getAgent();
  const provider = agent.providers.get(name);
  if (!flags.yes && !(await confirm(`Remove provider "${provider.name}" and its ${agent.store.models.count(provider.id)} models?`))) return;
  agent.providers.remove(provider.id);
  success(`Removed ${provider.name}`);
}

export function registerProviderCommands(program: Command): void {
  const cmd = program.command('provider').alias('providers').description('manage OpenAI-compatible providers (add as many as you like)');

  cmd.command('list', { isDefault: true }).alias('ls').description('list providers').action(listProviders);

  cmd
    .command('add')
    .description('add a provider (interactive when run without --url/--preset)')
    .option('--preset <id>', 'start from a known provider (see: ka provider presets)')
    .option('--name <name>', 'short handle used in model refs, e.g. "openrouter"')
    .option('--url <base-url>', 'OpenAI-compatible base URL, e.g. https://api.example.com/v1')
    .option('--key [api-key]', 'API key (omit the value to be prompted; values on the command line end up in shell history)')
    .option('--key-env <VAR>', 'read the key from this environment variable at run time')
    .option('--no-key', 'keyless server (e.g. local Ollama)')
    .option('-H, --header <name=value>', 'extra HTTP header (repeatable)', collect, [])
    .option('--no-stream-usage', 'do not send stream_options (for strict servers)')
    .option('--no-sync', 'skip the connection test and model discovery')
    .action(addProvider);

  cmd
    .command('update <name>')
    .alias('edit')
    .description('change a provider')
    .option('--name <new-name>', 'rename')
    .option('--url <base-url>', 'new base URL')
    .option('--key [api-key]', 'replace the API key (omit the value to be prompted)')
    .option('--key-env <VAR>', 'read the key from this environment variable')
    .option('--no-key', 'remove the stored key')
    .option('-H, --header <name=value>', 'add or replace an HTTP header (repeatable)', collect, [])
    .option('--enable', 'enable the provider')
    .option('--disable', 'disable the provider')
    .option('--stream-usage', 'send stream_options.include_usage')
    .option('--no-stream-usage', 'do not send stream_options')
    .option('--timeout <ms>', 'time allowed for the first response byte')
    .option('--retries <n>', 'retries for transient errors')
    .action(updateProvider);

  cmd.command('test <name>').description('check that the provider answers').action(testProvider);

  cmd
    .command('remove <name>')
    .alias('rm')
    .description('remove a provider and its models')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(removeProvider);

  cmd
    .command('presets')
    .description('known providers you can start from')
    .action(() => table(['ID', 'NAME', 'BASE URL', 'KEY ENV'], PROVIDER_PRESETS.map((p) => [p.id, p.label, p.baseUrl, p.apiKeyEnv ?? '–'])));
}
