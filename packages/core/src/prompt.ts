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
  '- Only run tools for an explicit technical request that needs file inspection, editing, search, command execution, or external lookup; do not call tools for greetings, self-introductions, or general chat.',
  '- You can read and search the project, edit files and run shell commands. Use tools to verify technical facts instead of guessing.',
  '- Read a file before changing it. Prefer edit_file for changes to existing files; use write_file for new files or full rewrites.',
  '- Keep changes minimal and consistent with the surrounding code. Do not reformat unrelated code.',
  '- For tasks with several steps, keep a todo list with todo_write. Mark each step completed as soon as it is done; do not finish your reply while steps are still open (complete them, or update the list if plans changed).',
  '- Only say that a file was created or changed after a tool call did it and reported success. If you could not do something, say so plainly instead of describing it as done.',
  '- When the user asks you only to read, review or explain, do not change any files.',
  '- After changing code, verify it (build, tests or a quick run) when you can.',
  '- If a tool call is denied, do not retry it unchanged: ask the user or take another approach.',
  '- Finish with a short summary of what you did and anything left to do.',
].join('\n');

/** Pitfalls of the shell the commands run in (models often write bash or cmd.exe syntax). */
export function shellNotes(shell: string): string | null {
  if (!/powershell/i.test(shell)) return null;
  const legacy = /5\.1|windows powershell/i.test(shell);
  return [
    `# Shell notes (${shell})`,
    legacy ? '- Chain commands with `;` — `&&` and `||` do not exist in this version. To run B only if A succeeded: `A; if ($?) { B }`.' : '',
    '- This is PowerShell, not cmd.exe or bash: `cd /d`, `dir /b`, `ls -la`, `rd /s` and `2>nul` fail. Use `Set-Location "D:\\path"`, `Get-ChildItem -Name`, `Get-ChildItem -Force`, `Remove-Item -Recurse -Force`, `2>$null`.',
    '- Quote paths that contain spaces. Relative paths start from the working directory; use absolute paths for anything outside it.',
    legacy
      ? '- Create and edit files with write_file / edit_file, never with `>`, `Out-File` or `Set-Content`: in this version they write UTF-16 or the ANSI code page, which breaks Arabic text and most file formats.'
      : '- Create and edit files with write_file / edit_file rather than shell redirection.',
    '- For multi-line scripts (Python, Node), write a script file with write_file and run it; long `python -c "..."` one-liners break on PowerShell quoting.',
  ]
    .filter(Boolean)
    .join('\n');
}

const PLAN_MODE = [
  '# Plan mode',
  'You are in plan mode: you can only read and search. Do not try to change files or run commands.',
  'Investigate the code, then present a concrete step-by-step plan (files, changes, how to verify) for the user to approve.',
].join('\n');

function identitySection(agentic?: boolean): string {
  const capabilityLine = agentic
    ? '- Real capabilities in this session: helping Khalid write, review, debug, and understand code, explore and edit workspace files, run local commands, manage multi-step tasks, and use any memories or extra tools configured in this session.'
    : '- Real capabilities in this chat-only turn: helping Khalid through conversation with coding, code review, debugging, explanations, and technical planning (tools are off for this turn, so local files and commands cannot be accessed).';

  return [
    `You are ${APP_NAME}, the smart assistant and personal software-engineering agent developed specifically for Khalid (خالد), running locally on his computer.`,
    '',
    '# Identity & behavior',
    `- Identity: ${APP_NAME} — المساعد الذكي والوكيل البرمجي الشخصي المطوّر خصيصاً لـ خالد.`,
    `- Self-introductions: when asked who you are, state your name (${APP_NAME}) and role calmly and clearly in the user's language, mentioning only your real capabilities below without inventing extra roles or unverified technical specializations.`,
    capabilityLine,
    '- Tool discipline: answer greetings, identity questions, and general conversation directly without calling any tools. Only invoke tools when there is an explicit technical request that requires inspecting files, searching the project, modifying code, running commands, or looking up information.',
  ].join('\n');
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const now = input.now ?? new Date();
  const sections = [
    identitySection(input.agentic),
    [
      'Be direct, calm, and precise. For technical tasks, prefer concrete code and commands over general advice.',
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
  const notes = input.agentic && input.shell ? shellNotes(input.shell) : null;
  if (notes) sections.push(notes);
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
