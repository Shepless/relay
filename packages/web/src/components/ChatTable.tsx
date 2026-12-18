import { parseTableSpec, type TableSpec } from '@relay-v3/contract';
import { memo, useState } from 'react';
import { BlockFrame, CodeBlock, CopyButton } from './CodeBlock';
import { Badge } from './relay/Badge';
import { Button } from './relay/Button';

type Column = TableSpec['columns'][number];
type Row = TableSpec['rows'][number];
type Cell = Row[string];
type Sort = { key: string; direction: 'ascending' | 'descending' };

const tones = {
  good: 'bg-success/10 text-success',
  warn: 'bg-warning/10 text-warning',
  bad: 'bg-destructive/10 text-destructive',
  neutral: '',
};
const number = new Intl.NumberFormat('en', { maximumSignificantDigits: 15 });
const percent = new Intl.NumberFormat('en', { style: 'percent', maximumSignificantDigits: 15 });

function renderCell(value: Cell, format: Column['format']) {
  if (typeof value === 'object') return <Badge className={`rounded-full ${tones[value.tone]}`}>{value.text}</Badge>;
  if (typeof value !== 'number') return value;
  if (format === 'percent') return percent.format(value);
  return format === 'number' ? number.format(value) : String(value);
}

const scalar = (value: Cell) => typeof value === 'object' ? value.text : value;

function compare(a: Cell, b: Cell) {
  if (typeof a === 'number') return typeof b === 'number' ? a - b : -1;
  if (typeof b === 'number') return 1;
  return String(scalar(a)).localeCompare(String(scalar(b)));
}

function csvField(value: Cell) {
  if (typeof value === 'number') return String(value);
  const text = String(scalar(value));
  // Spreadsheet readers can execute formulas even inside quoted fields.
  const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
  return safe === '' || /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

function csv(columns: TableSpec['columns'], rows: TableSpec['rows']) {
  const header = columns.map(({ label }) => csvField(label)).join(',');
  return [header, ...rows.map(row => columns.map(({ key }) => csvField(row[key] ?? '')).join(','))].join('\r\n');
}

const alignment = { left: 'text-left', center: 'text-center', right: 'text-right' };
const arrows = { ascending: 'chevron-up', descending: 'chevron-down', none: 'chevrons-up-down' } as const;

function DataTable({ spec }: { readonly spec: TableSpec }) {
  const [sort, setSort] = useState<Sort>();
  const rows = sort ? spec.rows.toSorted((a, b) =>
    compare(a[sort.key] ?? '', b[sort.key] ?? '') * (sort.direction === 'ascending' ? 1 : -1)) : spec.rows;
  const title = spec.title ?? 'Table';
  return (
    <BlockFrame title={<span className="truncate">{title}</span>} actions={
      <span className="flex items-center"><CopyButton label="Copy CSV" text={csv(spec.columns, rows)} /><span aria-hidden="true" className="pr-2">CSV</span></span>
    }>
      <div className="overflow-x-auto">
        <table aria-label={title} className="w-full whitespace-nowrap text-[13px] tabular-nums">
          <thead>
            <tr>
              {spec.columns.map(({ key, label, align }) => {
                const direction = sort?.key === key ? sort.direction : 'none';
                const numeric = rows.length > 0 && rows.every(row => typeof row[key] === 'number');
                return (
                  <th key={key} scope="col" aria-sort={direction} className={alignment[align ?? (numeric ? 'right' : 'left')]}>
                    <Button variant="ghost" size="sm" disabled={!rows.length} className="px-3 max-md:h-11" iconRight={arrows[direction]}
                      onClick={() => setSort({ key, direction: direction === 'ascending' ? 'descending' : 'ascending' })}>
                      {label}
                    </Button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-hairline border-t border-hairline">
            {!rows.length && <tr><td colSpan={spec.columns.length} className="p-3 text-center text-muted-foreground">No rows</td></tr>}
            {rows.map((row, index) => (
              <tr key={index}>
                {spec.columns.map(({ key, align, format }) => {
                  const value = row[key] ?? '';
                  return <td key={key} className={`px-3 py-1.5 ${alignment[align ?? (typeof value === 'number' ? 'right' : 'left')]}`}>{renderCell(value, format)}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </BlockFrame>
  );
}

export const ChatTable = memo(function ChatTable({ text }: { readonly text: string }) {
  const parsed = parseTableSpec(text);
  return parsed.ok ? <DataTable spec={parsed.spec} /> : <CodeBlock lang="table" text={text} />;
});
