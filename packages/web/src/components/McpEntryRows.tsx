import type { McpServer } from '@relay-v3/contract';
import { Button, IconButton } from './relay/Button';
import { Checkbox, Input } from './relay/Form';
import { Icon } from './relay/Icon';
import { Column, Row, Text } from './relay/Layout';

/** One header or env row in the form. `kept` is a stored sealed value the owner has not replaced: its value never leaves the server. */
export interface EntryRow {
  readonly uid: number;
  readonly key: string;
  readonly value: string;
  readonly sealed: boolean;
  readonly hint: string | null;
  readonly kept: boolean;
}

export const entryRowsOf = (server: McpServer | null, kind: 'header' | 'env'): readonly EntryRow[] =>
  (server?.entries ?? []).filter((entry) => entry.kind === kind).map((entry, uid) => ({ uid, key: entry.key, value: entry.value ?? '', sealed: entry.sealed, hint: entry.hint, kept: entry.sealed }));

/** The wire form: an untouched stored secret carries no `value`, so the server keeps what it holds. */
export const entriesOf = (rows: readonly EntryRow[]) =>
  rows.filter((row) => row.key.trim() !== '').map((row) => (row.kept ? { key: row.key.trim() } : { key: row.key.trim(), value: row.value, sealed: row.sealed }));

interface Props {
  readonly label: string;
  readonly addLabel: string;
  readonly keyPlaceholder: string;
  readonly rows: readonly EntryRow[];
  readonly onChange: (rows: readonly EntryRow[]) => void;
}

/** Lockable key/value rows: a sealed row shows only its last characters until `Replace`. */
export function EntryRows({ label, addLabel, keyPlaceholder, rows, onChange }: Props) {
  const patch = (uid: number, change: Partial<EntryRow>) => onChange(rows.map((row) => (row.uid === uid ? { ...row, ...change } : row)));
  const add = () => onChange([...rows, { uid: Math.max(-1, ...rows.map((row) => row.uid)) + 1, key: '', value: '', sealed: true, hint: null, kept: false }]);
  return (
    <Column gap={2}>
      <Text variant="small" muted>{label}</Text>
      {rows.map((row) => (
        <Column key={row.uid} gap={1}>
          {row.kept ? <SealedRow row={row} onReplace={() => patch(row.uid, { kept: false, value: '', sealed: true })} onRemove={() => onChange(rows.filter((each) => each.uid !== row.uid))} /> : (
            <>
              <Row gap={2}>
                <Input size="md" code aria-label={`${label} name`} placeholder={keyPlaceholder} value={row.key} disabled={row.hint !== null} onChange={(event) => patch(row.uid, { key: event.target.value })} />
                <Input size="md" code aria-label={`${label} value`} type={row.sealed ? 'password' : 'text'} autoComplete="off" placeholder="Value" value={row.value} onChange={(event) => patch(row.uid, { value: event.target.value })} />
                <IconButton icon="x" label={`Remove ${row.key || 'row'}`} onClick={() => onChange(rows.filter((each) => each.uid !== row.uid))} />
              </Row>
              <Checkbox checked={row.sealed} onCheckedChange={(sealed) => patch(row.uid, { sealed })}>Seal this value</Checkbox>
            </>
          )}
        </Column>
      ))}
      <Row><Button size="sm" icon="plus" onClick={add}>{addLabel}</Button></Row>
      {rows.some((row) => row.sealed) && <Text variant="small" muted as="p">Sealed values are stored in SecretBox and never shown again — only the last 4 characters.</Text>}
    </Column>
  );
}

function SealedRow({ row, onReplace, onRemove }: { readonly row: EntryRow; readonly onReplace: () => void; readonly onRemove: () => void }) {
  return (
    <Row gap={2}>
      <Icon name="key-round" size={14} className="text-muted-foreground" />
      <Text variant="small" className="font-mono">{row.key}</Text>
      <Text variant="small" muted className="min-w-0 flex-1 truncate font-mono">{row.hint}</Text>
      <Button size="sm" variant="ghost" onClick={onReplace}>Replace<span className="sr-only"> {row.key}</span></Button>
      <IconButton icon="x" label={`Remove ${row.key}`} onClick={onRemove} />
    </Row>
  );
}
