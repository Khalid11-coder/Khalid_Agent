import { editFileTool, listDirTool, readFileTool, writeFileTool } from './fs-tools.js';
import { globTool, grepTool } from './search-tools.js';
import { runCommandTool } from './shell.js';
import { todoWriteTool } from './todo.js';
import { startProcessTool, inspectProcessTool, stopProcessTool, verifyCommandTool } from './processes.js';
import type { Tool } from './types.js';

export * from './types.js';
export { validateArgs } from './validate.js';
export { unifiedDiff, type DiffSummary } from './diff.js';
export { isInside, displayPath, canonicalPath } from './paths.js';
export { walkFiles } from './walk.js';
export { ProcessManager, startProcessTool, inspectProcessTool, stopProcessTool, verifyCommandTool } from './processes.js';
export { HEAD_CHARS, TAIL_CHARS, collapseRepeatedLines, detectShell, runCommand, translatePowerShellChain, type CommandResult, type RunCommandOptions, type ShellInfo, type ShellKind } from './shell.js';
export { editFileTool, globTool, grepTool, listDirTool, readFileTool, runCommandTool, todoWriteTool, writeFileTool };

/** Every built-in tool, in the order they are offered to the model. */
export function builtinTools(): Tool[] {
  return [readFileTool, listDirTool, globTool, grepTool, editFileTool, writeFileTool, runCommandTool, startProcessTool, inspectProcessTool, stopProcessTool, verifyCommandTool, todoWriteTool];
}
