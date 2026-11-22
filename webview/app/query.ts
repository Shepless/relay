import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from '../../src/shared/contracts/runtimeApi';
import type { UpdateTopic } from '../../src/shared/contracts/webviewProtocol';
import type { Bridge } from './bridge';

export interface QueryOptions {
  /** Read again when the host says one of these changed (see UPDATE_TOPICS). */
  topics?: UpdateTopic[];
  /** Read again when the store changes: any table ('all'), or only these. */
  tables?: 'all' | string[];
  /** At most this often for store changes, however fast they come (0: once per frame). */
  everyMs?: number;
  /** Read again from scratch when any of these change (what the screen is for: a chat, a topic). */
  key?: unknown[];
}

/**
 * The one way a Relay screen loads what it shows and keeps it current. It reads once, then again on
 * the topics and store changes it is told to follow, throttled. An answer that arrives after a newer
 * read was asked for is dropped, so what is shown is never older than what came before it. Nothing is
 * read, and no timer is left, after the screen is gone. `load` returns the value, or undefined to keep
 * what is shown.
 */
export function useQuery<T>(bridge: Bridge, load: () => Promise<T | undefined>, options: QueryOptions = {}): { value: T | undefined; /** Reads again now; settled once what was read is what is shown. */ reload(): Promise<void> } {
  const [value, setValue] = useState<T | undefined>();
  const latest = useRef(load);
  latest.current = load;
  const asked = useRef(0);
  const again = useRef<() => Promise<void>>(() => Promise.resolve());
  /** The read asked for last: an answer to an earlier one is dropped, so only this one says what is shown. */
  const last = useRef<Promise<void>>(Promise.resolve());
  const topics = (options.topics ?? []).join(',');
  const tables = options.tables === 'all' ? 'all' : (options.tables ?? []).join(',');
  const everyMs = options.everyMs ?? 0;
  useEffect(() => {
    let gone = false;
    let frame = 0;
    let waiting = 0;
    const read = (): Promise<void> => {
      const mine = ++asked.current;
      return (last.current = latest.current().then(
        (next) => {
          if (!gone && mine === asked.current && next !== undefined) {
            setValue(next);
          }
        },
        () => undefined,
      ));
    };
    const soon = () => {
      if (everyMs) {
        waiting ||= window.setTimeout(() => {
          waiting = 0;
          void read();
        }, everyMs);
      } else {
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          void read();
        });
      }
    };
    again.current = read;
    void read();
    const offs: (() => void)[] = [];
    if (topics) {
      offs.push(bridge.on(topics.split(',') as UpdateTopic[], () => void read()));
    }
    if (tables) {
      const wanted = tables === 'all' ? undefined : new Set(tables.split(','));
      offs.push(bridge.onChanges((events: ChangeEvent[]) => (!wanted || events.some((event) => wanted.has(event.table))) && soon()));
    }
    return () => {
      gone = true;
      offs.forEach((off) => off());
      cancelAnimationFrame(frame);
      window.clearTimeout(waiting);
    };
  }, [bridge, topics, tables, everyMs, ...(options.key ?? [])]);
  return {
    value,
    // (a read that was overtaken by a newer one is not the end of it: wait for the one that counts)
    reload: async () => {
      let read = again.current();
      for (;;) {
        await read;
        if (last.current === read) {
          return;
        }
        read = last.current;
      }
    },
  };
}
