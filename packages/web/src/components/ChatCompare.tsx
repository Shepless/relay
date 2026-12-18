import { parseCompareSpec, type CompareSpec } from '@relay-v3/contract';
import { memo } from 'react';
import { cn } from '../ui/cn';
import { BlockFrame, CodeBlock } from './CodeBlock';
import { Badge } from './relay/Badge';

const tones = { good: 'text-success', warn: 'text-warning', bad: 'text-destructive', neutral: '' };

function renderValue(value: CompareSpec['rows'][number]['values'][number]) {
  if (typeof value === 'string') return value;
  return (
    <span className={tones[value.tone ?? 'neutral']}>
      {value.text}
      {value.delta && <span className="ml-1.5 inline-block text-xs font-medium">{value.delta}</span>}
    </span>
  );
}

export const ChatCompare = memo(function ChatCompare({ text }: { readonly text: string }) {
  const parsed = parseCompareSpec(text);
  if (!parsed.ok) return <CodeBlock lang="compare" text={text} />;
  const { title, columns, rows } = parsed.spec;
  return (
    <BlockFrame title={<span className="truncate">{title}</span>} actions={null}>
      <div className="overflow-x-auto">
        <table aria-label={title} className="w-full text-left text-[13px] tabular-nums [overflow-wrap:anywhere]">
          <thead>
            <tr>
              <th scope="col" className="min-w-24 px-3 py-2 font-medium text-muted-foreground">Criterion</th>
              {columns.map(({ id, label, badge, recommended }) => (
                <th key={id} scope="col" className={cn('min-w-32 px-3 py-2 font-medium', recommended && 'bg-primary/10 text-primary')}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {label}
                    {badge && <Badge className="h-auto min-h-5 whitespace-normal">{badge}</Badge>}
                    {recommended && badge?.toLowerCase() !== 'recommended' && <span className="text-xs">Recommended</span>}
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline border-t border-hairline">
            {rows.map(({ label, values }, index) => (
              <tr key={index} className="align-top">
                <th scope="row" className="px-3 py-2 font-medium text-muted-foreground">{label}</th>
                {columns.map(({ id, recommended }, i) => (
                  <td key={id} className={cn('px-3 py-2', recommended && 'bg-primary/5')}>
                    {renderValue(values[i] ?? '')}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </BlockFrame>
  );
});
