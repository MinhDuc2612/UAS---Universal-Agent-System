/**
 * UAS — load test (IF-010, simple half).
 *
 * `runLoad` sends N requests with at most C in flight and reports ok, errors
 * and latency (nearest-rank percentiles). It is for your own server; the CLI
 * wrapper (`uas ops load-test`) refuses non-loopback URLs without
 * `--allow-remote`. Loopback HTTP only.
 */

/** Nearest-rank percentile of an ascending-sorted array. Empty → 0. */
export function percentile(sortedMs: readonly number[], p: number): number {
  const n = sortedMs.length;
  if (n === 0) return 0;
  return sortedMs[Math.min(n, Math.max(1, Math.ceil((p / 100) * n))) - 1] ?? 0;
}

export interface LoadOptions {
  url: string;
  requests: number;
  concurrency: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface LoadResult {
  requests: number;
  ok: number;
  errors: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

/** Send `requests` requests to `url` with at most `concurrency` in flight. */
export async function runLoad(o: LoadOptions): Promise<LoadResult> {
  if (!Number.isInteger(o.requests) || o.requests < 1 || o.requests > 100_000) {
    throw new RangeError(`requests must be a whole number from 1 to 100000 (got ${o.requests})`);
  }
  if (!Number.isInteger(o.concurrency) || o.concurrency < 1 || o.concurrency > 256) {
    throw new RangeError(`concurrency must be a whole number from 1 to 256 (got ${o.concurrency})`);
  }
  const timeoutMs = o.timeoutMs ?? 10_000;
  const fetchFn = o.fetchFn ?? fetch;

  let ok = 0;
  let errors = 0;
  const times: number[] = [];
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= o.requests) return;
      const start = performance.now();
      try {
        const res = await fetchFn(o.url, { signal: AbortSignal.timeout(timeoutMs) });
        await res.arrayBuffer();
        if (res.status >= 200 && res.status < 300) ok++;
        else errors++;
      } catch {
        errors++;
      }
      times.push(performance.now() - start);
    }
  };

  const workers = Array.from({ length: Math.min(o.concurrency, o.requests) }, () => worker());
  await Promise.all(workers);

  times.sort((a, b) => a - b);
  return {
    requests: o.requests,
    ok,
    errors,
    errorRate: errors / o.requests,
    p50Ms: percentile(times, 50),
    p95Ms: percentile(times, 95),
    maxMs: times[times.length - 1] ?? 0,
  };
}
