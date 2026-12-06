/**
 * UAS — Model download: resumable + integrity-verified (LMH-002).
 *
 * Downloads a model file to a local path with:
 * - **Resumability**: a partial file (`<path>.part`) is kept, and on retry a
 *   `Range: bytes=<n>-` request is sent. A `206` response is appended; a `200`
 *   restarts the download; a `416` means the file is already complete.
 * - **Integrity**: the finished file is hashed (SHA-256). When an expected
 *   hash is supplied, a mismatch deletes the file and throws — a corrupt or
 *   tampered model is never accepted.
 *
 * The `fetch` is injectable so the test suite runs fully offline (mocked
 * `Response` bodies, no network).
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { defaultFetch, type FetchFn } from '../providers/http.js';
import type { DownloadProgress, DownloadResult } from './types.js';

export interface DownloadOptions {
  /** The URL to download from. */
  readonly url: string;
  /** The final destination path (the `.part` file is written alongside it). */
  readonly destPath: string;
  /** Expected SHA-256 hex of the complete file. When set, a mismatch fails. */
  readonly expectedSha256?: string;
  /** Injectable fetch. Defaults to the platform `fetch`. */
  readonly fetch?: FetchFn;
  /** Cancellation signal. */
  readonly signal?: AbortSignal;
  /** Progress callback (byte counts + completion). */
  readonly onProgress?: (progress: DownloadProgress) => void;
}

/** A download that failed integrity verification. */
export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

/** The `.part` path used for a resumable download of `destPath`. */
export function partPath(destPath: string): string {
  return `${destPath}.part`;
}

/** Compute the SHA-256 hex digest of a file. */
export async function sha256File(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/**
 * Download a model file, resuming an existing partial file and verifying its
 * integrity (LMH-002).
 */
export async function downloadModel(options: DownloadOptions): Promise<DownloadResult> {
  const fetch = options.fetch ?? defaultFetch;
  const partial = partPath(options.destPath);
  await mkdir(dirname(options.destPath), { recursive: true });

  // Existing partial? Resume from its size.
  let existing = 0;
  try {
    existing = (await stat(partial)).size;
  } catch {
    existing = 0;
  }

  const init: Parameters<typeof fetch>[1] = {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(existing > 0 ? { headers: { range: `bytes=${existing}-` } } : {}),
  };

  const res = await fetch(options.url, init);

  // 416: the range is unsatisfiable — the partial is already the full file.
  if (res.status === 416) {
    return finalize(partial, options.destPath, options);
  }
  if (!res.ok) {
    throw new Error(`Download failed: HTTP ${res.status} for ${options.url}`);
  }
  if (res.body === null) {
    throw new Error(`Download failed: empty body for ${options.url}`);
  }

  // 200 (full) → truncate the partial and write from the start. 206 (partial)
  // → append to the existing partial.
  const isPartial = res.status === 206;
  if (!isPartial) {
    await writeFile(partial, new Uint8Array(0));
  }

  let received = isPartial ? existing : 0;
  const total = readContentLength(res, isPartial ? existing : 0);

  const stream = createWriteStream(partial, { flags: isPartial ? 'a' : 'w' });
  const reader = res.body.getReader();
  try {
    for (;;) {
      if (options.signal?.aborted) throw new Error('Download aborted');
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      stream.write(Buffer.from(value));
      received += value.byteLength;
      options.onProgress?.({ received, ...(total !== undefined ? { total } : {}), done: false });
    }
  } finally {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      stream.end(() => resolvePromise());
      stream.on('error', rejectPromise);
    });
  }

  return finalize(partial, options.destPath, options);
}

/** Read the `content-length` header as the total size, when present. */
function readContentLength(res: Response, base: number): number | undefined {
  const len = Number(res.headers.get('content-length'));
  return Number.isFinite(len) && len > 0 ? base + len : undefined;
}

/** Verify integrity (when expected), then move the partial into place. */
async function finalize(partial: string, destPath: string, options: DownloadOptions): Promise<DownloadResult> {
  const sha256 = await sha256File(partial);
  if (options.expectedSha256 !== undefined && sha256.toLowerCase() !== options.expectedSha256.toLowerCase()) {
    await rm(partial, { force: true });
    throw new IntegrityError(`Integrity check failed: expected sha256 ${options.expectedSha256}, got ${sha256}`);
  }
  await rename(partial, destPath);
  const sizeBytes = (await stat(destPath)).size;
  options.onProgress?.({ received: sizeBytes, done: true });
  return { path: destPath, sizeBytes, sha256 };
}
