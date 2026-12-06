import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bridge } from '../../bridge';
import { useWantModels } from '../../views';
import { modelName, useTeam } from '../../team/TeamTab';
import { Choice } from '../../team/AgentEditor';
import { Hint, Label, Select } from '../../kit';
import { FieldRow, FieldRows } from '../FieldRow';
import { Feedback, useFeedback } from '../../feedback';
import type { ModelTiersView } from '../../../../src/shared/contracts/webviewProtocol';
import { Num } from '../Slices';

export type TierName = 'fast' | 'standard' | 'deep';
/** The three global model tiers, fastest first, as Settings names them. */
export const TIER_ROWS: { tier: TierName; label: string }[] = [
  { tier: 'fast', label: 'Fast / Low' },
  { tier: 'standard', label: 'Standard / Medium' },
  { tier: 'deep', label: 'Deep / High' },
];

/**
 * A tier entry as it is written ("Claude Code/haiku"): its AI tool (one set up, else up to the first "/") and model.
 * An entry written by hand with no "/" names no AI tool: it is all model.
 */
export function tierEntryOf(entry: string, runners: string[]): { runner: string; model: string } {
  const runner = runners.find((candidate) => entry.startsWith(`${candidate}/`)) ?? (entry.includes('/') ? entry.slice(0, entry.indexOf('/')) : undefined);
  return runner === undefined ? { runner: '', model: entry } : { runner, model: entry.slice(runner.length + 1) };
}

/** Whether a pool already holds an entry, as the settings compare them (`parseTierPool`: trimmed, any case). */
export function poolHas(pool: string[], entry: string): boolean {
  const wanted = entry.trim().toLowerCase();
  return pool.some((item) => item.trim().toLowerCase() === wanted);
}

/** A pool with one entry moved up (-1) or down (+1); out of range, the pool as it was. */
export function movedInPool(pool: string[], index: number, by: -1 | 1): string[] {
  const to = index + by;
  if (to < 0 || to >= pool.length) {
    return pool;
  }
  const next = [...pool];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

/** The tiers as the host answered them, or null when the answer is not the tiers (an older host, a stand-in). */
export function tiersOf(value: unknown): ModelTiersView | null {
  const given = value as Partial<ModelTiersView> | null | undefined;
  if (!given || !TIER_ROWS.every(({ tier }) => Array.isArray(given[tier]) && given[tier].every((entry) => typeof entry === 'string'))) {
    return null;
  }
  return given as ModelTiersView;
}

/**
 * Global Settings › General › Model tiers: the Fast, Standard and Deep tiers, each an ordered pool of "Tool/model"
 * picked from the AI tools that are set up. Every change is saved at once (`host.tiers.set`); a problem is said here
 * and the tiers are read again as they really are.
 */
export function ModelTiersEditor({ bridge }: { bridge: Bridge }) {
  const team = useTeam(bridge);
  // (models are picked here: they are read if the last reading is old)
  useWantModels(bridge);
  const feedback = useFeedback();
  const [tiers, setTiers] = useState<ModelTiersView | null | undefined>(undefined);
  const [drafts, setDrafts] = useState<Partial<Record<TierName, { runner: string; model: string }>>>({});
  const seqRef = useRef(0);
  const read = useCallback(() => {
    const seq = ++seqRef.current;
    void bridge.host('host.tiers.get', {}).then((answer) => {
      if (seq === seqRef.current) {
        setTiers(answer.ok ? tiersOf(answer.value) : null);
      }
    });
  }, [bridge]);
  useEffect(() => {
    read();
    return () => {
      seqRef.current += 1;
    };
  }, [read]);
  if (!tiers) {
    return null;
  }
  const runners = team?.runners ?? [];
  const catalog = team?.catalog ?? {};
  const save = (tier: TierName, next: string[]) => {
    const seq = ++seqRef.current;
    feedback.clear();
    setTiers({ ...tiers, [tier]: next });
    void bridge.host('host.tiers.set', { [tier]: next }).then((answer) => {
      const problem = !answer.ok ? (answer.error?.issues?.[0] ?? 'Could not save the model tiers.') : answer.value.problem;
      if (problem) {
        feedback.fail(problem);
        read();
      } else if (seq === seqRef.current) {
        // (saved: the tiers are read again as the host keeps them, trimmed and each entry once)
        feedback.clear();
        read();
      }
    });
  };
  // (Approach B: the tiers decide what every agent runs on, so they stay in view: one hairline row a tier, its pool in order)
  return (
    <div className="k-stack gs-tiers">
      <Label>Model tiers</Label>
      <Hint>Each tier is tried in order: when the first runs out of usage, the next takes over. Agents choose their tier on their own page.</Hint>
      <FieldRows>
        {TIER_ROWS.map(({ tier, label }) => {
          const pool = tiers[tier];
          const draft = drafts[tier] ?? { runner: runners[0] ?? '', model: '' };
          const entry = `${draft.runner}/${draft.model.trim()}`;
          const setDraft = (change: Partial<{ runner: string; model: string }>) => setDrafts((old) => ({ ...old, [tier]: { ...draft, ...change } }));
          return (
            <FieldRow key={tier} name={label} help={pool.length ? `${pool.length} in order, first tried first` : undefined}>
              <section className="ps-ctl gs-tier" aria-label={label}>
                {pool.length ? (
                  <div className="ps-list">
                    {pool.map((item, index) => {
                      const { runner, model } = tierEntryOf(item, runners);
                      const sub = !runner ? 'Names no AI tool' : runners.length && !runners.includes(runner) ? `${runner} is not set up` : undefined;
                      return (
                        <div key={`${index}:${item}`} className="ps-item gs-entry">
                          <Num>{index + 1}</Num>
                          <span className="gs-entry-t">
                            <b>{runner ? `${runner} · ${modelName(catalog, runner, model)}` : model}</b>
                            {sub ? <span>{sub}</span> : null}
                          </span>
                          <span className="k-seg" role="group" aria-label={`${label}: ${item}`}>
                            <button type="button" aria-label={`Move ${item} up`} title="Move up" disabled={index === 0} onClick={() => save(tier, movedInPool(pool, index, -1))}>
                              <span className="codicon codicon-arrow-up" aria-hidden="true" />
                            </button>
                            <button type="button" aria-label={`Move ${item} down`} title="Move down" disabled={index === pool.length - 1} onClick={() => save(tier, movedInPool(pool, index, 1))}>
                              <span className="codicon codicon-arrow-down" aria-hidden="true" />
                            </button>
                            <button type="button" aria-label={`Remove ${item}`} title="Remove" onClick={() => save(tier, pool.filter((_, at) => at !== index))}>
                              <span className="codicon codicon-close" aria-hidden="true" />
                            </button>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <Hint>Not set: agents on this tier run on their own model.</Hint>
                )}
                {runners.length ? (
                  <div className="k-line gs-add">
                    <Select label={`${label}: AI tool to add`} value={draft.runner} onChange={(runner) => setDraft({ runner, model: '' })} options={runners.map((runner) => ({ value: runner, label: runner }))} />
                    <Choice label={`${label}: model to add`} value={draft.model} options={catalog[draft.runner]?.models ?? []} empty="Choose a model…" onChange={(model) => setDraft({ model })} />
                    <span className="k-seg" role="group" aria-label={`${label}: add`}>
                      <button
                        type="button"
                        disabled={!draft.runner || !draft.model.trim() || poolHas(pool, entry)}
                        onClick={() => {
                          setDrafts((old) => ({ ...old, [tier]: { runner: draft.runner, model: '' } }));
                          save(tier, [...pool, entry]);
                        }}
                      >
                        <span className="codicon codicon-add" aria-hidden="true" /> Add
                      </button>
                    </span>
                  </div>
                ) : (
                  <Hint>{team ? 'No AI tool is set up yet. See Subscriptions.' : 'Reading your AI tools…'}</Hint>
                )}
              </section>
            </FieldRow>
          );
        })}
      </FieldRows>
      <Feedback said={feedback.said} />
    </div>
  );
}
