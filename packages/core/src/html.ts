/**
 * HTML → readable Markdown-ish text for the model: keeps headings, paragraphs, lists, links, code and tables;
 * drops scripts, styles, navigation and page chrome. Regex-based and dependency-free — good for documentation
 * pages, not a full HTML parser.
 */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', laquo: '«', raquo: '»' };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

const stripTags = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, ''));

function absolute(href: string, base: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

export interface ReadablePage {
  title: string;
  markdown: string;
}

export function htmlToMarkdown(html: string, baseUrl: string): ReadablePage {
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim();
  let body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head|template|iframe|canvas|form|button|select)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|footer|aside)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<header\b[\s\S]*?<\/header>/gi, (h) => (/<h1\b/i.test(h) ? h : ''));

  // Prefer the main content when the page marks it.
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body)?.[1] ?? /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body)?.[1];
  if (main && stripTags(main).trim().length > 200) body = main;

  // Code blocks first, protected from the rest of the conversion.
  const blocks: string[] = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const lang = /class="[^"]*(?:language|lang)-([\w+-]+)/i.exec(inner)?.[1] ?? '';
    blocks.push(`\n\`\`\`${lang}\n${stripTags(inner.replace(/<br\s*\/?>/gi, '\n')).replace(/\n+$/, '')}\n\`\`\`\n`);
    return `\u0000${blocks.length - 1}\u0000`;
  });

  body = body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n: string, t: string) => `\n\n${'#'.repeat(Number(n))} ${stripTags(t).trim()}\n\n`)
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, t: string) => {
      const text = stripTags(t).trim();
      if (!text) return '';
      if (/^(javascript:|#)/i.test(href)) return text;
      return `[${text}](${absolute(decodeEntities(href), baseUrl)})`;
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, t: string) => `\`${stripTags(t)}\``)
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|tr|table|ul|ol|blockquote|dl|dt|dd|figure|header)>/gi, '\n')
    .replace(/<(p|div|section|table|ul|ol|blockquote|tr)\b[^>]*>/gi, '\n')
    .replace(/<img\b[^>]*alt\s*=\s*["']([^"']+)["'][^>]*>/gi, '[image: $1]');

  let text = stripTags(body)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  text = text.replace(/\u0000(\d+)\u0000/g, (_, i: string) => blocks[Number(i)] ?? '');
  return { title, markdown: text };
}
