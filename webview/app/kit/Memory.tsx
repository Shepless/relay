import { useState } from 'react';
import { FRESH_PERCENT, fullnessTone } from '../../../src/shared/limits';

/** How full an agent's memory is, in percent, from what its AI tool reports; undefined when it reports nothing usable. */
export function memoryPercent(context: { used?: unknown; size?: unknown } | null | undefined): number | undefined {
  return context && typeof context.used === 'number' && typeof context.size === 'number' && context.size > 0 ? Math.max(0, Math.min(100, Math.round((context.used / context.size) * 100))) : undefined;
}

/**
 * An agent's memory, beside a chat's message box (the owner, 2026-11-29, docs/design/mockups/first-use-fixes.html): a
 * small bar and "Lead's memory: 62% used", then a quiet "Start fresh". The bar is plain, amber from 75% and red from
 * 90%: the rule of the usage bars (`fullnessTone`). An AI tool that reports nothing shows neither (the caller draws
 * this only when there is a figure).
 */
export function MemoryMeter({ agent, percent, onFresh, busy, freshing }: { agent: string; percent: number; /** "Start fresh"; left out, only the meter. */ onFresh?(): void | Promise<unknown>; /** The agent is mid-reply: it can be started fresh once it has finished. */ busy?: boolean; /** "Start fresh" is already in flight. */ freshing?: boolean }) {
  const [working, setWorking] = useState(false);
  const starting = !!freshing || working;
  const tone = fullnessTone(percent);
  const says = `${agent}’s memory: ${percent}% used`;
  const start = () => {
    if (!onFresh || busy || starting) {
      return;
    }
    const out = onFresh();
    if (out && typeof (out as Promise<unknown>).then === 'function') {
      setWorking(true);
      void (out as Promise<unknown>).finally(() => setWorking(false));
    }
  };
  return (
    <>
      <span className={`k-meter k-mem${tone ? ' k-mem-warn' : ''}`} title={`How much of what ${agent} can hold at once is in use. Relay starts a fresh ${agent} at about ${FRESH_PERCENT}%, once ${agent} has finished what it is saying.`}>
        <span className={`k-bar${tone ? ` k-bar-${tone}` : ''}`} role="img" aria-label={says}>
          <i style={{ width: `${percent}%` }} />
        </span>
        {says}
      </span>
      {onFresh ? (
        <button type="button" className="k-ghost" disabled={busy || starting} title={`${agent} starts again with a summary of this conversation and the project as it stands. Nothing is lost from the thread.`} onClick={start}>
          {starting ? 'Starting fresh…' : 'Start fresh'}
        </button>
      ) : null}
    </>
  );
}
