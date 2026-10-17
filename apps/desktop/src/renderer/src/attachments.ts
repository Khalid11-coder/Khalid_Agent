import type { Attachment, ChatMessage, ContentPart } from '@khalid-agent/shared';

/**
 * Renderer-side twin of core/attachments.ts (core uses Node APIs and cannot load here). The formats must match:
 * images as image_url parts, text files as `<file name="…">` blocks after the typed text.
 */

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const FILE_BLOCK = /^<file name="([^"]*)">\n([\s\S]*)\n<\/file>$/;

export const formatSize = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

/** A dropped or pasted file → attachment (images and text/code files only). */
export async function fileToAttachment(file: File): Promise<Attachment> {
  const name = file.name || (file.type.startsWith('image/') ? `pasted.${file.type.split('/')[1]}` : 'file.txt');
  if (IMAGE_TYPES.test(file.type)) {
    if (file.size > MAX_IMAGE_BYTES) throw new Error(`${name}: image is larger than 5 MB`);
    return { name, mimeType: file.type, kind: 'image', size: file.size, data: await readAsDataUrl(file) };
  }
  if (file.size > MAX_TEXT_CHARS * 4) throw new Error(`${name}: file is too large to attach`);
  const text = await file.text();
  if (text.slice(0, 8192).includes('\u0000')) throw new Error(`${name}: binary files cannot be attached (only images and text/code files)`);
  if (text.length > MAX_TEXT_CHARS) throw new Error(`${name}: file is too long`);
  return { name, mimeType: file.type || 'text/plain', kind: 'text', size: file.size, data: text };
}

/** Same shape the core stores, for showing the message before the server confirms it. */
export function buildContent(text: string, attachments: Attachment[]): string | ContentPart[] {
  if (!attachments.length) return text;
  return [
    { type: 'text', text },
    ...attachments.filter((a) => a.kind === 'text').map((a): ContentPart => ({ type: 'text', text: `<file name="${a.name.replace(/"/g, "'")}">\n${a.data}\n</file>` })),
    ...attachments.filter((a) => a.kind === 'image').map((a): ContentPart => ({ type: 'image_url', image_url: { url: a.data } })),
  ];
}

export interface SplitContent {
  text: string;
  files: { name: string; chars: number }[];
  images: string[];
}

export function splitContent(message: ChatMessage): SplitContent {
  if (typeof message.content === 'string' || message.content === null) return { text: message.content ?? '', files: [], images: [] };
  if (message.role !== 'user') return { text: '', files: [], images: [] };
  const out: SplitContent = { text: '', files: [], images: [] };
  message.content.forEach((part, i) => {
    if (part.type === 'image_url') out.images.push(part.image_url.url);
    else {
      const m = FILE_BLOCK.exec(part.text);
      if (m && i > 0) out.files.push({ name: m[1]!, chars: m[2]!.length });
      else out.text += (out.text ? '\n' : '') + part.text;
    }
  });
  return out;
}
