import { createInterface } from 'node:readline';
import type { ModelInfo, ProviderConfig } from '@khalid-agent/shared';
import { formatModelRef } from '@khalid-agent/core';
import { c, formatTokens, out } from './ui.js';

export const isInteractive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);

export class InputCancelled extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'InputCancelled';
  }
}

/** One line of input. Resolves `fallback` on empty input; rejects InputCancelled on Ctrl+C / Ctrl+D. */
export function ask(question: string, fallback = ''): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const hint = fallback ? c.dim(` (${fallback})`) : '';
  return new Promise((resolve, reject) => {
    let answered = false;
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => {
      if (!answered) {
        out();
        reject(new InputCancelled());
      }
    });
    rl.question(`${question}${hint}: `, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim() || fallback);
    });
  });
}

export async function confirm(question: string, defaultYes = false): Promise<boolean> {
  const answer = (await ask(`${question} ${c.dim(defaultYes ? '[Y/n]' : '[y/N]')}`)).toLowerCase();
  return answer === '' ? defaultYes : answer === 'y' || answer === 'yes';
}

/** Reads a secret without echoing it (shows • per character). Paste works. */
export function askSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return ask(question);
  process.stdout.write(`${question}: `);
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003' || ch === '\u0004') return finish(new InputCancelled());
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch < ' ') continue;
        value += ch;
        process.stdout.write('•');
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** Numbered choice from a short list. */
export async function choose<T>(question: string, items: T[], label: (item: T) => string, defaultIndex = 0): Promise<T> {
  items.forEach((item, i) => out(`  ${c.cyan(String(i + 1).padStart(2))}. ${label(item)}`));
  for (;;) {
    const answer = await ask(question, String(defaultIndex + 1));
    const n = Number(answer);
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1]!;
    out(c.yellow(`Enter a number between 1 and ${items.length}`));
  }
}

export type ModelEntry = { provider: ProviderConfig; model: ModelInfo };

/** Pick a model from a possibly long list: type to filter, then choose by number. */
export async function pickModel(entries: ModelEntry[], question = 'Model'): Promise<string> {
  const refs = entries.map((e) => ({ ...e, ref: formatModelRef(e.provider.name, e.model.modelId) }));
  let filter = '';
  for (;;) {
    const matches = refs.filter((r) => r.ref.toLowerCase().includes(filter.toLowerCase()));
    const shown = matches.slice(0, 20);
    if (matches.length === 0) out(c.yellow(`No models match "${filter}"`));
    shown.forEach((m, i) => {
      const ctx = m.model.contextWindow ? c.dim(` ${formatTokens(m.model.contextWindow)} ctx`) : '';
      out(`  ${c.cyan(String(i + 1).padStart(2))}. ${m.ref}${ctx}`);
    });
    if (matches.length > shown.length) out(c.dim(`  … ${matches.length - shown.length} more — type part of a name to filter`));
    const answer = await ask(`${question} (number, filter text, or full provider/model)`);
    const n = Number(answer);
    if (answer && Number.isInteger(n) && n >= 1 && n <= shown.length) return shown[n - 1]!.ref;
    if (answer.includes('/') && !refs.some((r) => r.ref.toLowerCase().includes(answer.toLowerCase()))) return answer;
    const exact = refs.find((r) => r.ref === answer);
    if (exact) return exact.ref;
    filter = answer;
  }
}
