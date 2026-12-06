import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { downloadModel, IntegrityError, sha256File, partPath } from '../../../src/intelligence/model-hub/downloader.js';
import type { FetchFn } from '../../../src/intelligence/providers/http.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'uas-lmh-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A fetch that returns a body of the given bytes (with optional content-length). */
function bodyFetch(bytes: Uint8Array, status = 200, contentLength?: number): FetchFn {
  return async () => {
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
    if (contentLength !== undefined) headers['content-length'] = String(contentLength);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    return new Response(body, { status, headers });
  };
}

describe('downloadModel (LMH-002)', () => {
  it('downloads a file and verifies its sha256', async () => {
    const data = new TextEncoder().encode('model-weights-bytes');
    const dest = join(dir, 'model.gguf');
    const result = await downloadModel({ url: 'http://x/m.gguf', destPath: dest, fetch: bodyFetch(data) });
    expect(result.path).toBe(dest);
    expect(result.sizeBytes).toBe(data.length);
    expect(result.sha256).toBe(await sha256File(dest));
  });

  it('rejects a file whose sha256 does not match (and removes it)', async () => {
    const data = new TextEncoder().encode('weights');
    const dest = join(dir, 'model.gguf');
    await expect(
      downloadModel({ url: 'http://x/m.gguf', destPath: dest, expectedSha256: 'deadbeef', fetch: bodyFetch(data) })
    ).rejects.toBeInstanceOf(IntegrityError);
    // The corrupt file must not be left in place.
    const { stat } = await import('node:fs/promises');
    await expect(stat(dest)).rejects.toThrow();
  });

  it('resumes a partial download with a Range header and appends', async () => {
    const dest = join(dir, 'model.gguf');
    const part = partPath(dest);
    const firstHalf = new TextEncoder().encode('ABCDE');
    const secondHalf = new TextEncoder().encode('FGHIJ');
    await writeFile(part, firstHalf);

    // The mock asserts a Range header for the existing 5 bytes, then returns
    // the remaining bytes.
    let sawRange: string | undefined;
    const fetch: FetchFn = async (_url, init) => {
      sawRange = init?.headers?.['range'];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(secondHalf);
            controller.close();
          },
        }),
        { status: 206, headers: { 'content-length': String(secondHalf.length) } }
      );
    };

    const result = await downloadModel({ url: 'http://x/m.gguf', destPath: dest, fetch });
    expect(sawRange).toBe('bytes=5-');
    expect(result.sizeBytes).toBe(10);
    const content = await (await import('node:fs/promises')).readFile(dest, 'utf8');
    expect(content).toBe('ABCDEFGHIJ');
  });

  it('treats a 416 response as already complete', async () => {
    const dest = join(dir, 'model.gguf');
    const part = partPath(dest);
    const full = new TextEncoder().encode('COMPLETE');
    await writeFile(part, full);
    const fetch: FetchFn = async () => new Response(null, { status: 416 });
    const result = await downloadModel({ url: 'http://x/m.gguf', destPath: dest, fetch });
    expect(result.sizeBytes).toBe(full.length);
    expect(result.path).toBe(dest);
  });

  it('reports progress and a final done event', async () => {
    const data = new TextEncoder().encode('12345');
    const dest = join(dir, 'model.gguf');
    const events: number[] = [];
    await downloadModel({
      url: 'http://x/m.gguf',
      destPath: dest,
      fetch: bodyFetch(data),
      onProgress: (p) => events.push(p.received),
    });
    expect(events.at(-1)).toBe(data.length);
  });

  it('throws on a non-OK response', async () => {
    const dest = join(dir, 'model.gguf');
    const fetch: FetchFn = async () => new Response('nope', { status: 500 });
    await expect(downloadModel({ url: 'http://x/m.gguf', destPath: dest, fetch })).rejects.toThrow(/HTTP 500/);
  });
});
