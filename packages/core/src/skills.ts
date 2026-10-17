import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { defineTool, ToolError, type Tool } from '@khalid-agent/tools';

/**
 * Skills: reusable instructions saved as Markdown, for tasks you do often ("write release notes",
 * "review this PR our way"). Two ways to use one:
 *   • type `/<name> [arguments]` — the skill's text becomes the message ($ARGUMENTS is replaced)
 *   • the model sees the list (name + description) and loads one with the use_skill tool when it fits
 *
 * Locations (a project skill overrides a global one with the same name):
 *   <data dir>/skills/<name>/SKILL.md  or  <data dir>/skills/<name>.md
 *   <project>/.khalid/skills/<name>/SKILL.md  or  <project>/.khalid/skills/<name>.md
 * Optional front matter:  ---\nname: …\ndescription: …\n---
 */

export interface Skill {
  name: string;
  description: string;
  body: string;
  path: string;
  scope: 'global' | 'project';
}

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function parseSkillFile(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, '').trim();
  }
  return { meta, body: text.slice(m[0].length).trim() };
}

function readDir(dir: string, scope: Skill['scope']): Skill[] {
  if (!existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let file: string | null = null;
    let fallbackName = entry;
    try {
      if (statSync(full).isDirectory()) {
        if (existsSync(join(full, 'SKILL.md'))) file = join(full, 'SKILL.md');
      } else if (entry.toLowerCase().endsWith('.md')) {
        file = full;
        fallbackName = basename(entry, '.md');
      }
    } catch {
      continue;
    }
    if (!file) continue;
    const { meta, body } = parseSkillFile(readFileSync(file, 'utf8'));
    const name = (meta.name ?? fallbackName).toLowerCase();
    if (!NAME_RE.test(name) || !body) continue;
    const description = meta.description ?? body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').slice(0, 160) ?? '';
    skills.push({ name, description, body, path: file, scope });
  }
  return skills;
}

export function loadSkills(dataDir: string, projectPath: string | null): Skill[] {
  const byName = new Map<string, Skill>();
  for (const s of readDir(join(dataDir, 'skills'), 'global')) byName.set(s.name, s);
  if (projectPath) for (const s of readDir(join(projectPath, '.khalid', 'skills'), 'project')) byName.set(s.name, s);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `/name args` → the skill's text with $ARGUMENTS filled in, or null if `text` is not a skill invocation. */
export function expandSkill(text: string, skills: Skill[]): { text: string; skill: Skill; args: string } | null {
  const m = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const skill = skills.find((s) => s.name === m[1]!.toLowerCase());
  if (!skill) return null;
  const args = (m[2] ?? '').trim();
  const body = skill.body.includes('$ARGUMENTS') ? skill.body.replaceAll('$ARGUMENTS', args) : args ? `${skill.body}\n\nArguments: ${args}` : skill.body;
  return { text: body, skill, args };
}

export function skillsPromptSection(skills: Skill[]): string {
  if (!skills.length) return '';
  return [
    '# Skills',
    'Saved instructions for specific kinds of tasks. When a task matches one, call use_skill with its name first and follow it:',
    ...skills.map((s) => `- ${s.name}: ${s.description}`),
  ].join('\n');
}

export function useSkillTool(getSkills: () => Skill[]): Tool {
  return defineTool<{ name: string }>({
    name: 'use_skill',
    description: 'Load the full instructions of a skill listed under "# Skills" in the system prompt.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill name' } }, required: ['name'] },
    risk: 'read',
    summary: (i) => i.name,
    async run(input) {
      const skill = getSkills().find((s) => s.name === input.name.toLowerCase());
      if (!skill) throw new ToolError(`No skill named "${input.name}". Available: ${getSkills().map((s) => s.name).join(', ') || 'none'}`);
      return { output: `# Skill: ${skill.name}\n\n${skill.body}`, meta: { skill: skill.name } };
    },
  });
}
