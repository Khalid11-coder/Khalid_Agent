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
}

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
    ]
      .filter(Boolean)
      .join('\n'),
  ];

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
