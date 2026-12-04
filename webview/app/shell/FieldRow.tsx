import type { ReactNode } from 'react';

/**
 * Settings (Approach B): one hairline row a setting, its name and a short line of help in a 220px column
 * beside its control; one column on a phone. Longer help and rare actions go behind a `Disclosure` under the control.
 */
export function FieldRow({ name, help, children }: { name: string; help?: string; children?: ReactNode }) {
  return (
    <div className="field ps-field">
      <div className="fl">
        <b>{name}</b>
        {help ? <span>{help}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** The rows of a Settings tab, edge to edge between hairlines. */
export function FieldRows({ children }: { children: ReactNode }) {
  return <div className="ps-fields">{children}</div>;
}
