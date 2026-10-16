import { messageText, type ChatMessage } from '@khalid-agent/shared';

export const TITLE_INSTRUCTIONS =
  'Write a short title (3 to 7 words) for the conversation below, in the same language the user wrote in. ' +
  'Reply with the title only: no quotes, no "Title:", no final punctuation.';

/** The request sent to the title model. */
export function titlePrompt(firstUser: ChatMessage, firstAnswer?: ChatMessage): ChatMessage[] {
  const user = messageText(firstUser).slice(0, 1500);
  const answer = firstAnswer ? messageText(firstAnswer).slice(0, 600) : '';
  return [
    { role: 'system', content: TITLE_INSTRUCTIONS },
    { role: 'user', content: `User: ${user}${answer ? `\n\nAssistant: ${answer}` : ''}` },
  ];
}

/** Turns a model's reply into a clean one-line title, or '' if nothing usable came back. */
export function cleanTitle(raw: string, max = 80): string {
  const withoutThinking = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '');
  let title = withoutThinking.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  // Peel decorations layer by layer: **"Title: X."** → X
  for (let previous = ''; previous !== title; ) {
    previous = title;
    title = title
      .replace(/^#+\s*/, '')
      .replace(/^(?:title|العنوان)\s*[:：]\s*/i, '')
      .replace(/^["'“”«»`*_]+|["'“”«»`*_]+$/g, '')
      .replace(/[.。!؟?،,:;]+$/u, '')
      .trim();
  }
  title = title.replace(/\s+/g, ' ');
  return title.length <= max ? title : `${title.slice(0, max - 1).trimEnd()}…`;
}
