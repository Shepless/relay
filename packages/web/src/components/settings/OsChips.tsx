import { OPERATING_SYSTEMS, OS_LABELS } from '@relay-v3/contract';
import { ToggleGroup, ToggleGroupItem } from '../../ui/toggle-group';

export type OsName = (typeof OPERATING_SYSTEMS)[number];

/** Multi-select operating-system chips, drawn like selected segments; emits picks in the contract's canonical order. */
export function OsChips({ value, onChange, disabled }: { readonly value: readonly OsName[]; readonly onChange: (next: OsName[]) => void; readonly disabled?: boolean }) {
  return (
    <ToggleGroup type="multiple" aria-label="Operating systems" value={[...value]} disabled={disabled} onValueChange={(next) => onChange(OPERATING_SYSTEMS.filter((os) => next.includes(os)))} className="h-8">
      {OPERATING_SYSTEMS.map((os) => (
        <ToggleGroupItem key={os} value={os} className="h-6.5 text-[13px]">{OS_LABELS[os]}</ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
