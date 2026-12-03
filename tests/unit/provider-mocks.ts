/**
 * UAS — Shared mock helpers for provider adapter tests (M3).
 *
 * Builds offline `Response` objects (JSON, SSE, NDJSON) so the provider
 * tests run with no network and no live keys. Adapters receive these via
 * their injectable `FetchFn`.
 */
import type { FetchFn, FetchInit } from '../../src/intelligence/providers/http.js';

/** A `Response` with a JSON body. */
export function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

/** A `Response` with a plain-text body. */
export function textResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/plain' } });
}

/** A `Response` whose body is an SSE stream of the given frames. */
export function sseResponse(frames: readonly string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const text = frames.map((f) => (f.endsWith('\n\n') ? f : `${f}\n\n`)).join('');
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** A `Response` whose body is an NDJSON stream of the given values. */
export function ndjsonResponse(values: readonly unknown[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const text = values.map((v) => JSON.stringify(v)).join('\n') + '\n';
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
}

/** Recorded call to a mock fetch (url + init). */
export interface RecordedCall {
  readonly url: string;
  readonly init: FetchInit | undefined;
}

/**
 * A mock `FetchFn` that records every call and returns responses from a
 * queue (FIFO) or a fallback. Useful for asserting on request bodies/headers
 * and for multi-call scenarios (e.g. router fallback).
 */
export function mockFetch(
  responses: readonly Response[],
  opts?: { fallback?: Response; throw?: boolean }
): {
  fetch: FetchFn;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  let i = 0;
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, init });
    if (opts?.throw) throw new Error('network down');
    const next = responses[i] ?? opts?.fallback;
    i += 1;
    if (next === undefined) throw new Error('mockFetch: no response queued');
    return next;
  };
  return { fetch, calls };
}

/** Parse the JSON body of a recorded call. */
export function callBody(call: RecordedCall): Record<string, unknown> {
  return JSON.parse(call.init?.body ?? '{}') as Record<string, unknown>;
}
