/**
 * UAS — giving a model an image (IN-013): `uas run --image`, and a secret
 * image file that must never leave the machine (SG-013).
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import { createRuntime, guardedFetch, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { FileClassifier, registerClassifier } from '../../src/security/classification.js';
import { DlpFilter } from '../../src/security/dlp.js';
import { ResidencyGuard } from '../../src/security/residency.js';
import { mockProvider, textResponse } from '../unit/runtime/mock-provider.js';

const png = (): Buffer =>
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(300)]);
const CAT = png();

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-image-'));
  writeFileSync(join(root, 'cat.png'), CAT);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('uas run --image', () => {
  let runtime: UasRuntime;
  let requests: ChatRequest[];
  let err: string[];
  let ctx: CliContext;
  const run = (...argv: string[]) => createCli().execute('run', argv, ctx);

  beforeEach(() => {
    requests = [];
    err = [];
    runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('a cat')], onCall: (r) => void requests.push(r) }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit: new AuditLog({ dir: join(root, 'audit') }),
      config: loadConfig({ cwd: root, globalDir: join(root, 'g'), env: {}, session: { homeDir: join(root, 'h') } }),
    });
    ctx = { cwd: root, config: runtime.config, out: () => undefined, err: (l) => void err.push(l), runtime };
  });
  afterEach(() => runtime.close());

  it('sends the task text and the image to the model', async () => {
    expect(await run('what is in it', '--image', 'cat.png')).toBe(0);
    const first = requests[0]!.messages.find((m) => m.role === 'user')!;
    expect(first.content).toEqual([
      { type: 'text', text: 'what is in it' },
      { type: 'image', url: `data:image/png;base64,${CAT.toString('base64')}`, mimeType: 'image/png' },
    ]);
  });

  it('refuses a file that is not an image, and a file that is missing', async () => {
    writeFileSync(join(root, 'notes.txt'), 'hello');
    expect(await run('x', '--image', 'notes.txt')).toBe(2);
    expect(await run('x', '--image', 'nope.png')).toBe(2);
    expect(err.join('\n')).toMatch(/png, jpg, gif or webp/);
    expect(requests).toHaveLength(0);
  });
});

describe('SG-013: a secret image never leaves', () => {
  it('a call that carries a secret image to a cloud model is blocked; a local model still gets it', async () => {
    const classifier = new FileClassifier({ root });
    classifier.set('cat.png', 'secret');
    const unregister = registerClassifier(classifier);
    const sent: string[] = [];
    const fetch = guardedFetch(
      new ResidencyGuard({ allowedEndpoints: ['https://cloud.example'] }),
      new DlpFilter({}),
      (url) => {
        sent.push(String(url));
        return Promise.resolve(new Response('{}'));
      }
    );
    const ask = (image: Buffer) => ({
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: 'what is in it' },
            { type: 'image' as const, url: `data:image/png;base64,${image.toString('base64')}`, mimeType: 'image/png' },
          ],
        },
      ],
    });
    try {
      const cloud = new AnthropicAdapter({ apiKey: 'k', baseUrl: 'https://cloud.example', fetch });
      await expect(cloud.chat(ask(CAT))).rejects.toMatchObject({ message: expect.stringContaining('cat.png: secret') });
      await guardedFetch(new ResidencyGuard({}), new DlpFilter({}), (url) => {
        sent.push(String(url));
        return Promise.resolve(new Response('{}'));
      })('http://127.0.0.1:11434/api/chat', { method: 'POST', body: JSON.stringify(ask(CAT)) });
      await cloud.chat(ask(png())).catch(() => undefined); // another image: sent (the empty reply may not parse)
      expect(sent).toEqual(['http://127.0.0.1:11434/api/chat', 'https://cloud.example/v1/messages']);
    } finally {
      unregister();
    }
  });
});
