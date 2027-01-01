import type { RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';

/** One group of typed fields as the tab's save bar sees it. */
export interface SectionForm {
  readonly invalid: boolean;
  /** Saves the group's edits; resolves to what to show when it failed, null when it went through. */
  readonly save: () => Promise<RenderedSurface | null>;
  readonly discard: () => void;
}

export type ReportSection = (name: string, form: SectionForm | null) => void;

/** Collects the groups with unsaved edits so one tab-level bar saves or discards them together. */
export function useSaveSections() {
  // One state, so a failed save's error goes the moment no group is left unsaved and the bar can dismiss itself.
  const [state, setState] = useState<{ readonly forms: ReadonlyMap<string, SectionForm>; readonly saving: boolean; readonly error: RenderedSurface | undefined }>(
    { forms: new Map(), saving: false, error: undefined },
  );
  const report: ReportSection = useCallback((name, form) => setState((now) => {
    const forms = new Map(now.forms);
    if (form === null) forms.delete(name);
    else forms.set(name, form);
    return { ...now, forms, error: forms.size === 0 ? undefined : now.error };
  }), []);
  const { forms } = state;
  const save = () => {
    setState((now) => ({ ...now, saving: true, error: undefined }));
    void Promise.all([...forms.values()].map((form) => form.save())).then((results) =>
      setState((now) => ({ ...now, saving: false, error: now.forms.size === 0 ? undefined : results.find((each) => each !== null) ?? undefined })));
  };
  const discard = () => {
    forms.forEach((form) => form.discard());
    setState((now) => ({ ...now, saving: false, error: undefined }));
  };
  return { sections: [...forms.keys()], invalid: [...forms.values()].some((form) => form.invalid), saving: state.saving, error: state.error, report, save, discard };
}

/** Reports a group's unsaved edits while `dirty`; the latest `save`/`discard` run, so they may close over fresh state. */
export function useReportSection(report: ReportSection, name: string, dirty: boolean, invalid: boolean, save: SectionForm['save'], discard: SectionForm['discard']) {
  const latest = useRef({ save, discard });
  useEffect(() => { latest.current = { save, discard }; });
  useEffect(() => {
    if (!dirty) return undefined;
    report(name, { invalid, save: () => latest.current.save(), discard: () => latest.current.discard() });
    return () => report(name, null);
  }, [report, name, dirty, invalid]);
}
