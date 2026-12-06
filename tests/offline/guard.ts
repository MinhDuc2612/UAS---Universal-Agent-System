/**
 * In-process offline guard for the M11 suite: every non-loopback fetch or
 * socket connect throws, and is recorded in `blocked` so a call that some
 * code catches and hides still fails the test.
 *
 * The OS-level block (scripts/test-offline.sh) is the real proof; this guard
 * makes plain `npm test` catch the same mistakes on any machine.
 */
import net from 'node:net';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
const socketProto = net.Socket.prototype as unknown as { connect: Connect };

/** Target host of a Socket#connect call; undefined = local (IPC path or default localhost). */
function hostOf(args: unknown[]): string | undefined {
  // net.connect() passes its normalized args as one array.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const [first, second] = list;
  if (typeof first === 'object' && first !== null) {
    const opts = first as { host?: string; path?: string };
    return opts.path !== undefined ? undefined : opts.host;
  }
  return typeof second === 'string' ? second : undefined;
}

export interface OfflineGuard {
  /** Hosts the code tried to reach since install (or the last reset). */
  readonly blocked: string[];
  uninstall(): void;
}

export function installOfflineGuard(): OfflineGuard {
  const blocked: string[] = [];
  const block = (host: string): Error => {
    blocked.push(host);
    return new Error(`offline guard: blocked network access to ${host}`);
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!LOOPBACK.has(host)) return Promise.reject(block(host));
    return realFetch(input, init);
  };
  const realConnect = socketProto.connect;
  socketProto.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (host !== undefined && !LOOPBACK.has(host)) throw block(host);
    return realConnect.apply(this, args);
  };

  return {
    blocked,
    uninstall() {
      globalThis.fetch = realFetch;
      socketProto.connect = realConnect;
    },
  };
}
