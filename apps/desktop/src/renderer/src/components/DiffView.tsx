import { cx } from './ui';

/** A unified diff with line colors. Always left-to-right. */
export function DiffView({ diff, max = 400 }: { diff: string; max?: number }) {
  const lines = diff.split('\n');
  const shown = lines.slice(0, max);
  return (
    <div className="ltr-block overflow-x-auto rounded-lg border border-line bg-[#0b0e14] font-mono text-[12px] leading-[1.55]" dir="ltr">
      {shown.map((line, i) => {
        const kind = line.startsWith('+++') || line.startsWith('---') ? 'head' : line.startsWith('@@') ? 'hunk' : line[0];
        return (
          <div
            key={i}
            className={cx(
              'px-3 whitespace-pre',
              kind === '+' && 'bg-[#12361f] text-[#9fe6b4]',
              kind === '-' && 'bg-[#3d1618] text-[#f4a7a3]',
              kind === 'hunk' && 'text-[#7aa2f7]',
              kind === 'head' && 'text-[#8b93a7]',
              kind !== '+' && kind !== '-' && kind !== 'hunk' && kind !== 'head' && 'text-[#c7cbd6]',
            )}
          >
            {line || ' '}
          </div>
        );
      })}
      {lines.length > max && <div className="px-3 py-1 text-[#8b93a7]">… {lines.length - max} more lines</div>}
    </div>
  );
}
