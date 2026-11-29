import { Check, Copy } from 'lucide-react';
import { isValidElement, memo, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { api } from '../store';

const RTL_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_RE = /[A-Za-z]/g;
// Strip URLs, paths, filenames (e.g. package.json, math.js), and snake_case identifiers
// so leading technical terms do not flip an Arabic sentence to LTR.
const TECH_TOKEN_RE = /https?:\/\/\S+|(?:[A-Za-z]:)?(?:[\w.-]+)?[\\/][\w./\\-]+|\b[\w-]+(?:\.[A-Za-z0-9]{1,8})+\b|\b[A-Za-z]+(?:_[A-Za-z0-9]+)+\b/g;

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

function proseTextOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(proseTextOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) {
    if (node.type === 'code' || node.type === 'pre' || node.type === InlineCode || node.type === CodeBlock) return '';
    return proseTextOf(node.props.children);
  }
  return '';
}

/**
 * Picks `'rtl'` when a block's prose is predominantly RTL (preventing sentences starting with
 * filenames/identifiers like `package.json` or `math.js` from reversing), otherwise `'auto'`.
 */
export function bidiDir(node: ReactNode): 'rtl' | 'auto' {
  const prose = proseTextOf(node).replace(TECH_TOKEN_RE, ' ');
  const rtlCount = prose.match(RTL_RE)?.length ?? 0;
  if (rtlCount === 0) return 'auto';
  const latinCount = prose.match(LATIN_RE)?.length ?? 0;
  return rtlCount >= latinCount ? 'rtl' : 'auto';
}

function InlineCode({ children, className }: { children?: ReactNode; className?: string }) {
  return (
    <code className={className} dir="ltr">
      {children}
    </code>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="group relative" dir="ltr">
      <button
        type="button"
        className="absolute top-2 right-2 rounded-md bg-white/8 p-1.5 text-white/60 opacity-0 transition group-hover:opacity-100 hover:text-white"
        title="Copy"
        onClick={() => {
          void navigator.clipboard.writeText(textOf(children).replace(/\n$/, ''));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </button>
      <pre dir="ltr">{children}</pre>
    </div>
  );
}

/** Markdown for model output: GFM, highlighted code (always LTR), links open in the browser. */
export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className={streaming ? 'md caret' : 'md'} dir="auto">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: true, ignoreMissing: true }]]}
        components={{
          pre: CodeBlock,
          code: InlineCode,
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (href) void api.call('app.openExternal', href);
              }}
            >
              {children}
            </a>
          ),
          p: ({ children }) => <p dir={bidiDir(children)}>{children}</p>,
          li: ({ children }) => <li dir={bidiDir(children)}>{children}</li>,
          ul: ({ children }) => <ul dir={bidiDir(children)}>{children}</ul>,
          ol: ({ children }) => <ol dir={bidiDir(children)}>{children}</ol>,
          h1: ({ children }) => <h1 dir={bidiDir(children)}>{children}</h1>,
          h2: ({ children }) => <h2 dir={bidiDir(children)}>{children}</h2>,
          h3: ({ children }) => <h3 dir={bidiDir(children)}>{children}</h3>,
          h4: ({ children }) => <h4 dir={bidiDir(children)}>{children}</h4>,
          h5: ({ children }) => <h5 dir={bidiDir(children)}>{children}</h5>,
          h6: ({ children }) => <h6 dir={bidiDir(children)}>{children}</h6>,
          blockquote: ({ children }) => <blockquote dir={bidiDir(children)}>{children}</blockquote>,
          th: ({ children }) => <th dir={bidiDir(children)}>{children}</th>,
          td: ({ children }) => <td dir={bidiDir(children)}>{children}</td>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
