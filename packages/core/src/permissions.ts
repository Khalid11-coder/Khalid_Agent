import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import type { PermissionSubject, Tool } from '@khalid-agent/tools';

/**
 * Permission rules decide, per tool call, whether to allow, ask or deny — before the mode's default applies.
 *
 *   <target>              every call of that tool or group
 *   <target>(<pattern>)   only calls whose path or command matches
 *
 * target:  a tool name (run_command, edit_file, …), a risk group (read, write, execute) or `*`
 * pattern: a glob for paths, relative to the project root (`src/**`, `**\/.env*`);
 *          for commands, the command text where `*` matches anything (`npm test*`, `git status`)
 *
 * Precedence: deny > ask > allow > mode default. A command chain (`a && b | c`) is allowed only when every
 * part matches an allow rule; it is denied or asked if any part matches.
 */

export type RuleAction = 'allow' | 'ask' | 'deny';
export const RULE_ACTIONS: readonly RuleAction[] = ['allow', 'ask', 'deny'];

export interface PermissionRules {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

/** Where a rule set comes from. `project-file` is `.khalid/settings.json`, meant to be committed and shared. */
export type RuleScope = 'session' | 'project' | 'project-file' | 'global';

export interface RuleSet {
  scope: RuleScope;
  rules: PermissionRules;
}

export interface ParsedRule {
  raw: string;
  target: string;
  pattern: string | null;
}

export interface Evaluation {
  action: RuleAction | 'default';
  rule?: string;
  scope?: RuleScope;
}

const RULE_RE = /^\s*([A-Za-z_*][\w*-]*)\s*(?:\(([\s\S]*)\))?\s*$/;

export function parseRule(raw: string): ParsedRule {
  const m = RULE_RE.exec(raw);
  if (!m) throw new Error(`Invalid permission rule "${raw}". Use tool, tool(pattern), or group(pattern) — e.g. run_command(npm test*)`);
  const pattern = m[2]?.trim();
  if (m[2] !== undefined && !pattern) throw new Error(`Invalid permission rule "${raw}": empty pattern`);
  return { raw: raw.trim(), target: m[1]!.toLowerCase(), pattern: pattern ?? null };
}

/** A target is a tool name, a risk group, `*`, or a name glob such as `mcp__github__*`. */
function targets(rule: ParsedRule, tool: Tool): boolean {
  const name = tool.name.toLowerCase();
  if (rule.target === '*' || rule.target === name || rule.target === tool.risk) return true;
  return rule.target.includes('*') && wildcard(rule.target).test(name);
}

/**
 * Splits a shell command into the commands it runs, on `&&`, `||`, `;`, `|`, `&` and newlines outside quotes.
 * `opaque` marks constructs we cannot see into (`$(…)`, backticks, process substitution).
 */
export function splitCommand(command: string): { segments: string[]; opaque: boolean } {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    // `&` in redirections (2>&1, &>file) is not an operator.
    const redirect = ch === '&' && (command[i - 1] === '>' || command[i - 1] === '<' || command[i + 1] === '>');
    if (!redirect && (ch === ';' || ch === '\n' || ch === '|' || ch === '&')) {
      segments.push(current);
      current = '';
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return {
    segments: segments.map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean),
    // A prefix rule cannot authorize redirection, expansion, script blocks or nested evaluation.
    // This is deliberately conservative across PowerShell, cmd and POSIX shells, not a shell sandbox.
    opaque: /[<>()[\]{}$`%!\r]|\\["']/.test(command) || quote !== null,
  };
}

const wildcardCache = new Map<string, RegExp>();

function wildcard(pattern: string): RegExp {
  let re = wildcardCache.get(pattern);
  if (!re) {
    const body = pattern
      .trim()
      .replace(/\s+/g, ' ')
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('[\\s\\S]*');
    re = new RegExp(`^${body}$`);
    wildcardCache.set(pattern, re);
  }
  return re;
}

const toPosix = (p: string) => p.split(sep).join('/');
const isWindows = process.platform === 'win32';

/** Path as rules see it: relative to the project root (posix), or absolute when outside it. */
export function rulePath(root: string, cwd: string, path: string): string {
  const abs = resolve(cwd, path);
  const rel = relative(root, abs);
  if (rel === '') return '.';
  if (rel.startsWith('..') || isAbsolute(rel)) return toPosix(abs);
  return toPosix(rel);
}

function pathMatches(pattern: string, key: string): boolean {
  const clean = pattern.replace(/^\.\//, '');
  if (picomatch(clean, { dot: true, windows: false, nocase: isWindows })(key)) return true;
  // `src/**` also covers the folder itself (e.g. grep with path "src").
  return clean.endsWith('/**') && key.toLowerCase() === clean.slice(0, -3).toLowerCase();
}

export class PermissionPolicy {
  private readonly parsed: { action: RuleAction; scope: RuleScope; rule: ParsedRule }[] = [];
  /** Rules that failed to parse; reported, never applied. */
  readonly invalid: { scope: RuleScope; rule: string; error: string }[] = [];

  constructor(
    sets: RuleSet[],
    private readonly root: string,
    private readonly cwd: string = root,
  ) {
    for (const { scope, rules } of sets) {
      for (const action of RULE_ACTIONS) {
        for (const raw of rules[action] ?? []) {
          try {
            this.parsed.push({ action, scope, rule: parseRule(raw) });
          } catch (err) {
            this.invalid.push({ scope, rule: raw, error: (err as Error).message });
          }
        }
      }
    }
  }

  evaluate(tool: Tool, input: unknown): Evaluation {
    const subject = tool.subject?.(input) ?? null;
    return this.evaluateSubject(tool, subject);
  }

  evaluateSubject(tool: Tool, subject: PermissionSubject | null): Evaluation {
    const relevant = (action: RuleAction) => this.parsed.filter((p) => p.action === action && targets(p.rule, tool));

    for (const action of ['deny', 'ask'] as const) {
      const hit = relevant(action).find((p) => this.matchesAny(p.rule, subject));
      if (hit) return { action, rule: hit.rule.raw, scope: hit.scope };
    }
    const allow = this.allowedBy(relevant('allow'), subject);
    return allow ? { action: 'allow', rule: allow.rule.raw, scope: allow.scope } : { action: 'default' };
  }

  /** Deny/ask: the rule matches if it matches the call at all (any part of a command chain). */
  private matchesAny(rule: ParsedRule, subject: PermissionSubject | null): boolean {
    if (rule.pattern === null) return true;
    if (!subject) return false;
    if (subject.kind === 'path') return pathMatches(rule.pattern, rulePath(this.root, this.cwd, subject.path));
    const re = wildcard(rule.pattern);
    const whole = subject.command.trim().replace(/\s+/g, ' ');
    return re.test(whole) || splitCommand(subject.command).segments.some((s) => re.test(s));
  }

  /** Allow: every part of a command chain must be covered; opaque commands are never auto-allowed by a pattern. */
  private allowedBy(rules: { scope: RuleScope; rule: ParsedRule }[], subject: PermissionSubject | null) {
    const unconditional = rules.find((r) => r.rule.pattern === null);
    if (unconditional) return unconditional;
    if (!subject) return undefined;
    if (subject.kind === 'path') {
      const key = rulePath(this.root, this.cwd, subject.path);
      return rules.find((r) => pathMatches(r.rule.pattern!, key));
    }
    const { segments, opaque } = splitCommand(subject.command);
    if (opaque || segments.length === 0) return undefined;
    let first: (typeof rules)[number] | undefined;
    for (const segment of segments) {
      const hit = rules.find((r) => wildcard(r.rule.pattern!).test(segment));
      if (!hit) return undefined;
      first ??= hit;
    }
    return first;
  }
}

/** Rules to offer when the user picks "always allow" for this call. */
export function suggestRules(tool: Tool, input: unknown, root: string, cwd: string = root): string[] {
  const subject = tool.subject?.(input) ?? null;
  if (!subject) return [tool.name];
  if (subject.kind === 'path') {
    const key = rulePath(root, cwd, subject.path);
    const inside = !key.startsWith('/') && !/^[A-Za-z]:\//.test(key);
    const slash = key.indexOf('/');
    const pattern = inside && slash > 0 ? `${key.slice(0, slash)}/**` : key;
    return [`${tool.risk === 'read' ? tool.name : tool.risk}(${pattern})`];
  }
  const { segments, opaque } = splitCommand(subject.command);
  if (opaque) return [];
  if (segments.some((s) => /^(?:\S*[\\/])?(?:node|python[\d.]*|pwsh|powershell|cmd|bash|sh|zsh|ruby|perl)(?:\.exe)?(?:\s|$)/i.test(s))) return [];
  const rules = segments.map((segment) => {
    const [first = '', second] = segment.split(' ');
    const prefix = second && !second.startsWith('-') && !second.includes('/') && !second.includes('\\') ? `${first} ${second}` : first;
    return `${tool.name}(${prefix}*)`;
  });
  return [...new Set(rules)];
}

export const PROJECT_RULES_FILE = '.khalid/settings.json';

/** Reads `permissions` from the project's `.khalid/settings.json`, if present. */
export function readProjectRulesFile(root: string): { rules: PermissionRules; error?: string } {
  const file = join(root, PROJECT_RULES_FILE);
  if (!existsSync(file)) return { rules: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { permissions?: PermissionRules };
    return { rules: parsed.permissions ?? {} };
  } catch (err) {
    return { rules: {}, error: `${PROJECT_RULES_FILE}: ${(err as Error).message}` };
  }
}
