import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import type { Attachment, ChatMessage, ContentPart } from '@khalid-agent/shared';

/**
 * Attachments on user messages: images become image parts (for vision models), text and code files are
 * embedded as `<file name="…">` blocks. Stored in the message itself, so history, resume and export keep them.
 */

export const MAX_ATTACHMENTS = 10;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_CHARS = 200_000;
/** Rough cost of one image in the context window (providers vary by size). */
export const IMAGE_TOKENS = 1000;

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const FILE_BLOCK = /^<file name="([^"]*)">\n([\s\S]*)\n<\/file>$/;

const escapeName = (name: string) => name.replace(/"/g, "'");

/** Validates a list of attachments; throws with a message the user can act on. */
export function checkAttachments(attachments: Attachment[]): void {
  if (attachments.length > MAX_ATTACHMENTS) throw new Error(`Too many attachments (max ${MAX_ATTACHMENTS})`);
  for (const a of attachments) {
    if (a.kind === 'image') {
      if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(a.data)) throw new Error(`${a.name}: unsupported image (use PNG, JPEG, GIF or WebP)`);
      if ((a.data.length - a.data.indexOf(',') - 1) * 0.75 > MAX_IMAGE_BYTES) throw new Error(`${a.name}: image is larger than 5 MB`);
    } else if (a.data.length > MAX_TEXT_CHARS) {
      throw new Error(`${a.name}: file is too long (max ${MAX_TEXT_CHARS.toLocaleString('en')} characters)`);
    }
  }
}

/** The user message content for `text` plus attachments (a plain string when there are none). */
export function buildUserContent(text: string, attachments: Attachment[]): string | ContentPart[] {
  if (!attachments.length) return text;
  const parts: ContentPart[] = [{ type: 'text', text }];
  for (const a of attachments) if (a.kind === 'text') parts.push({ type: 'text', text: `<file name="${escapeName(a.name)}">\n${a.data}\n</file>` });
  for (const a of attachments) if (a.kind === 'image') parts.push({ type: 'image_url', image_url: { url: a.data } });
  return parts;
}

export interface MessageAttachments {
  /** What the user typed. */
  text: string;
  files: { name: string; text: string }[];
  images: string[];
}

/** Splits a stored user message back into typed text, attached files and images (for display). */
export function splitUserContent(message: ChatMessage): MessageAttachments {
  if (message.role !== 'user' || typeof message.content === 'string') {
    return { text: typeof message.content === 'string' ? message.content : '', files: [], images: [] };
  }
  const out: MessageAttachments = { text: '', files: [], images: [] };
  message.content.forEach((part, i) => {
    if (part.type === 'image_url') out.images.push(part.image_url.url);
    else {
      const m = FILE_BLOCK.exec(part.text);
      if (m && i > 0) out.files.push({ name: m[1]!, text: m[2]! });
      else out.text += (out.text ? '\n' : '') + part.text;
    }
  });
  return out;
}

export const imageCount = (message: ChatMessage): number =>
  message.role === 'user' && Array.isArray(message.content) ? message.content.filter((p) => p.type === 'image_url').length : 0;

/** Reads a file from disk as an attachment (images by extension; anything else must be text). */
export function readAttachment(path: string): Attachment {
  const name = basename(path);
  const size = statSync(path).size;
  const imageType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (imageType) {
    if (size > MAX_IMAGE_BYTES) throw new Error(`${name}: image is larger than 5 MB`);
    return { name, mimeType: imageType, kind: 'image', size, data: `data:${imageType};base64,${readFileSync(path).toString('base64')}` };
  }
  if (size > MAX_TEXT_CHARS * 4) throw new Error(`${name}: file is too large to attach`);
  const buf = readFileSync(path);
  if (buf.subarray(0, 8192).includes(0)) throw new Error(`${name}: binary files cannot be attached (only images and text/code files)`);
  const text = buf.toString('utf8');
  if (text.length > MAX_TEXT_CHARS) throw new Error(`${name}: file is too long (max ${MAX_TEXT_CHARS.toLocaleString('en')} characters)`);
  return { name, mimeType: 'text/plain', kind: 'text', size, data: text };
}
