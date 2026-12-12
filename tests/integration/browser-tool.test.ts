/**
 * UAS — `browser` tool (IN-013): real headless Chromium against two local
 * servers. Server A is allowed by the policy; server B is not. The page on A
 * loads an image from B: that request must never reach B.
 * Skipped when Playwright's Chromium is not installed.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserTool, playwrightInstalled } from '../../src/runtime/browser-tool.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { FileClassifier, registerClassifier } from '../../src/security/classification.js';
import { PermissionEngine, type PermissionRule } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';

const chromium = playwrightInstalled()
  ? ((await import('playwright' as string)) as { chromium: { executablePath(): string } }).chromium
  : undefined;
const haveChromium = chromium !== undefined && existsSync(chromium.executablePath());

let a: Server;
let b: Server;
let A: string;
let B: string;
const hitsOnB: string[] = [];

const listen = (s: Server): Promise<string> =>
  new Promise((done) => s.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

beforeAll(async () => {
  b = createServer((req, res) => {
    hitsOnB.push(req.url ?? '');
    res.end('x');
  });
  B = await listen(b);
  a = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url?.startsWith('/result')) {
      const q = new URL(req.url, A).searchParams.get('q');
      res.end(`<title>Result</title><p>You searched for ${q}</p>`);
      return;
    }
    res.end(
      `<title>Home</title><p>Hello from A</p><img src="${B}/pixel.png">` +
        `<form action="/result"><input id="q" name="q"><button id="go">Go</button></form>`
    );
  });
  A = await listen(a);
});
afterAll(() => {
  a.close();
  b.close();
});

const executor = (rules: PermissionRule[]) =>
  new ToolExecutor({
    root: tmpdir(),
    tools: [browserTool],
    sandbox: new Sandbox({ root: tmpdir(), backend: new NullSandbox() }),
    permissions: new PermissionEngine(rules),
  });
const allowA = (): PermissionRule[] => [{ name: 'allow-a', effect: 'allow', kind: 'network', match: `${A}/**` }];

describe('browser tool', () => {
  it('is denied when the policy allows no network (the default)', async () => {
    const r = await executor([]).execute('browser', { url: `${A}/` });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/Denied by policy/);
  });

  it('refuses to type text from a secret file, before any page is opened', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-browser-'));
    writeFileSync(join(root, 'keys.txt'), 'PROD_API_KEY=sk-live-abcdef123456\n');
    const classifier = new FileClassifier({ root });
    classifier.set('keys.txt', 'secret');
    const unregister = registerClassifier(classifier);
    try {
      const r = await executor(allowA()).execute('browser', {
        url: `${A}/`,
        steps: [{ fill: '#q', text: 'PROD_API_KEY=sk-live-abcdef123456' }],
      });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/keys\.txt: secret/);
    } finally {
      unregister();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!haveChromium)(
    'reads an allowed page, fills and submits a form; a request to a host not allowed never leaves',
    async () => {
      const r = await executor(allowA()).execute('browser', {
        url: `${A}/`,
        steps: [{ fill: '#q', text: 'cats' }, { click: '#go' }, { wait: 'p' }],
      });
      expect(r.error).toBeUndefined();
      expect(r.output).toContain(`url: ${A}/result?q=cats`);
      expect(r.output).toContain('title: Result');
      expect(r.output).toContain('You searched for cats');
      expect(r.output).toContain(`blocked (not allowed by policy): ${B}/pixel.png`);
      expect(hitsOnB).toEqual([]);
    },
    30_000
  );
});
