import { useEffect, useRef } from 'react';

/** Call `fn` now and then every `ms` while `active` (live views, CC-007/CC-009). Uses the latest `fn`. */
export function usePoll(fn: () => void, ms: number, active = true): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (!active) return;
    latest.current();
    const timer = setInterval(() => latest.current(), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
}

/** An error as display text. */
export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
