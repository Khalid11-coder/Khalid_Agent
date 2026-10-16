import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP_NAME } from '@khalid-agent/shared';

/** Files read from the project root and injected as project instructions, first match wins. */
export const INSTRUCTION_FILES = ['KHALID.md', 'AGENTS.md'] as const;
const MAX_INSTRUCTIONS_CHARS = 20_000;

export function readProjectInstructions(projectPath: string): { file: string; content: string } | null {
  for (const file of INSTRUCTION_FILES) {
    const path = join(projectPath, file);
    if (!existsSync(path)) continue;
    try {
      const content = readFileSync(path, 'utf8').trim();
      if (content) return { file, content: content.slice(0, MAX_INSTRUCTIONS_CHARS) };
    } catch {
      // Unreadable instructions should never block a conversation.
    }
  }
  return null;
}

export interface SystemPromptInput {
  cwd: string;
  projectName?: string;
  /** Session-specific instructions set by the user. */
  custom?: string | null;
  now?: Date;
  /** Tools are available this turn. */
  agentic?: boolean;
  /** Read-only mode: the model may investigate but not change anything. */
  planMode?: boolean;
  /** Shell commands run in, e.g. "Windows PowerShell 5.1". */
  shell?: string;
  /** Pre-rendered memory section (see memoryPromptSection). */
  memory?: string;
}

const AGENT_GUIDELINES = [
  '# Working with tools',
  '- You can read and search the project, edit files and run shell commands. Use the tools to check facts instead of guessing.',
  '- Read a file before changing it. Prefer edit_file for changes to existing files; use write_file for new files or full rewrites.',
  '- Keep changes minimal and consistent with the surrounding code. Do not reformat unrelated code.',
  '- For tasks with several steps, keep a todo list with todo_write and update it as you go.',
  '- After changing code, verify it (build, tests or a quick run) when you can.',
  '- If a tool call is denied, do not retry it unchanged: ask the user or take another approach.',
  '- Finish with a short summary of what you did and anything left to do.',
].join('\n');

const PLAN_MODE = [
  '# Plan mode',
  'You are in plan mode: you can only read and search. Do not try to change files or run commands.',
  'Investigate the code, then present a concrete step-by-step plan (files, changes, how to verify) for the user to approve.',
].join('\n');

export function buildSystemPrompt(input: SystemPromptInput): string {
  const now = input.now ?? new Date();
  const sections = [
    `You are ${APP_NAME}, an expert software engineering assistant running locally on the user's computer.`,
    [
      'Be direct and precise. Prefer concrete code and commands over general advice.',
      "Reply in the user's language (Arabic or English), keeping code, identifiers and commands in English.",
      'When you are unsure, say so instead of guessing.',
    ].join('\n'),
    [
      '# Environment',
      `- Date: ${now.toISOString().slice(0, 10)}`,
      `- OS: ${process.platform}`,
      `- Working directory: ${input.cwd}`,
      input.projectName ? `- Project: ${input.projectName}` : '',
      input.shell ? `- Shell: ${input.shell}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  ];
  if (input.agentic) sections.push(AGENT_GUIDELINES);
  if (input.planMode) sections.push(PLAN_MODE);
  if (input.memory) sections.push(input.memory);

  const instructions = readProjectInstructions(input.cwd);
  if (instructions) sections.push(`# Project instructions (from ${instructions.file})\n${instructions.content}`);
  if (input.custom?.trim()) sections.push(`# Session instructions\n${input.custom.trim()}`);
  return sections.join('\n\n');
}

/** A short session title from the first user message. */
export function makeTitle(text: string, max = 60): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}
