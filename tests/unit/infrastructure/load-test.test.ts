/**
 * UAS — Load test (IF-010, simple half). Job 5 for the local model (see
 * `memory.md`).
 *
 * `runLoad` sends N requests with at most C in flight and reports ok, errors
 * and latency (nearest-rank percentiles). `uas ops load-test` wraps it. It is
 * for your own server: a URL that is not loopback needs `--allow-remote`.
 * Loopback HTTP only.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { opsCommand } from '../../../src/control/cli/commands/ops.js';
import { parseArgs, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { percentile, runLoad } from '../../../src/infrastructure/load-test.js';

let root: string;
let server: Server | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-load-'));
});
afterEach(async () => {
  if (server !== undefined) await new Promise((r) => server?.close(r));
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** A loopback server: waits `delayMs`, answers 500 for every `failEvery`-th request. Tracks max in flight. */
async function target(
  delayMs: number,
  failEvery = 0
): Promise<{ url: string; stats: { seen: number; maxInFlight: number } }> {
  const stats = { seen: 0, maxInFlight: 0 };
  let inFlight = 0;
  server = createServer((_req, res) => {
    const n = ++stats.seen;
    inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    setTimeout(() => {
      inFlight--;
      res.statusCode = failEvery > 0 && n % failEvery === 0 ? 500 : 200;
      res.end('ok');
    }, delayMs);
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/health`, stats };
}

describe('IF-010: percentile (nearest rank)', () => {
  const ms = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  it('p50 and p95 of ten values', () => {
    expect(percentile(ms, 50)).toBe(50);
    expect(percentile(ms, 95)).toBe(100);
    expect(percentile(ms, 100)).toBe(100);
  });
  it('one value, and no values', () => {
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 95)).toBe(0);
  });
});

describe('IF-010: runLoad', () => {
  it('sends every request, keeps to the concurrency, counts errors', async () => {
    const t = await target(20, 5);
    const r = await runLoad({ url: t.url, requests: 20, concurrency: 4 });
    expect(t.stats.seen).toBe(20);
    expect(t.stats.maxInFlight).toBeLessThanOrEqual(4);
    expect(t.stats.maxInFlight).toBeGreaterThanOrEqual(2); // it really runs in parallel
    expect(r).toMatchObject({ requests: 20, ok: 16, errors: 4, errorRate: 0.2 });
    expect(r.p50Ms).toBeGreaterThan(0);
    expect(r.p50Ms).toBeLessThanOrEqual(r.p95Ms);
    expect(r.p95Ms).toBeLessThanOrEqual(r.maxMs);
  });

  it('a server that is down gives errors, not a crash', async () => {
    const t = await target(0);
    await new Promise((r) => server?.close(r));
    server = undefined;
    const r = await runLoad({ url: t.url, requests: 3, concurrency: 2 });
    expect(r).toMatchObject({ requests: 3, ok: 0, errors: 3, errorRate: 1 });
  });

  it('refuses counts out of range', async () => {
    await expect(runLoad({ url: 'http://127.0.0.1:1/', requests: 0, concurrency: 1 })).rejects.toThrow(RangeError);
    await expect(runLoad({ url: 'http://127.0.0.1:1/', requests: 1, concurrency: 0 })).rejects.toThrow(RangeError);
    await expect(runLoad({ url: 'http://127.0.0.1:1/', requests: 100_001, concurrency: 1 })).rejects.toThrow(
      RangeError
    );
    await expect(runLoad({ url: 'http://127.0.0.1:1/', requests: 1, concurrency: 257 })).rejects.toThrow(RangeError);
  });
});

describe('IF-010: uas ops load-test', () => {
  function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      cwd: root,
      config: loadConfig({ cwd: root, globalDir: join(root, 'no-global'), env: {} }),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    };
    return opsCommand
      .run(parseArgs(['load-test', ...argv]), ctx)
      .then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }));
  }

  it('prints one summary line and exits 0', async () => {
    const t = await target(5);
    const r = await run(['--url', t.url, '--requests', '10', '--concurrency', '2']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/10 requests/);
    expect(r.out).toMatch(/p95/);
  });

  it('exits 1 when the error rate is over --max-error-rate', async () => {
    const t = await target(0, 1); // every request fails
    const r = await run(['--url', t.url, '--requests', '4', '--concurrency', '2', '--max-error-rate', '0.5']);
    expect(r.code).toBe(1);
  });

  it('refuses a --max-error-rate that is not a number from 0 to 1 (else the gate always passes)', async () => {
    const t = await target(0, 1);
    for (const bad of ['abc', '-0.1', '2']) {
      const r = await run(['--url', t.url, '--requests', '1', '--max-error-rate', bad]);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/max-error-rate/);
    }
  });

  it('refuses a URL that is not loopback without --allow-remote', async () => {
    const r = await run(['--url', 'https://example.com/', '--requests', '1']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--allow-remote/);
  });

  it('needs --url', async () => {
    const r = await run([]);
    expect(r.code).toBe(2);
  });
});
