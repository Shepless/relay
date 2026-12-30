import { ToggleGroup, ToggleGroupItem } from '../../ui/toggle-group';

export type OsName = 'linux' | 'macos' | 'windows';

const OPTIONS: readonly { readonly value: OsName; readonly label: string }[] = [
  { value: 'linux', label: 'Linux' },
  { value: 'macos', label: 'macOS' },
  { value: 'windows', label: 'Windows' },
];

/** Multi-select operating-system chips, drawn like selected segments. */
export function OsChips({ value, onChange, disabled }: { readonly value: readonly OsName[]; readonly onChange: (next: OsName[]) => void; readonly disabled?: boolean }) {
  return (
    <ToggleGroup type="multiple" aria-label="Operating systems" value={[...value]} disabled={disabled} onValueChange={(next) => onChange(OPTIONS.filter((o) => next.includes(o.value)).map((o) => o.value))} className="h-8">
      {OPTIONS.map((o) => (
        <ToggleGroupItem key={o.value} value={o.value} className="h-6.5 text-[13px]">{o.label}</ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
