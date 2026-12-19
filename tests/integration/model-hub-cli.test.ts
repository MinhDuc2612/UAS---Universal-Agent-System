/** LMH-007 + LMH-008 through the CLI: `uas models bench` and `uas models lora`. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig, type UasConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, ChatResponse } from '../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(answers: Record<string, string>, providers: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'uas-bench-'));
  roots.push(root);
  const config: UasConfig = {
    ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }),
    homeDir: join(root, 'home'),
    providers,
  };
  const provider = {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      const text = answers[request.model];
      if (text === undefined) throw new Error(`unknown model ${request.model}`);
      return {
        model: request.model,
        content: [{ type: 'text', text }],
        stopReason: 'end',
        usage: { inputTokens: 5, outputTokens: 5 },
      };
    },
  };
  const runtime = createRuntime({
    provider,
    cwd: root,
    config,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
  });
  runtimes.push(runtime);
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = { cwd: root, config, out: (l) => out.push(l), err: (l) => err.push(l), runtime };
  return { root, ctx, out, err };
}

describe('uas models bench', () => {
  it('ranks the models, best first', async () => {
    const s = setup({ good: '391 desserts {"ok": true}', bad: 'no idea' });
    const code = await createCli().execute('models', ['bench', 'bad,good,gone'], s.ctx);
    expect(code).toBe(0);
    const rows = s.out.filter((l) => /^(good|bad|gone)\b/.test(l));
    expect(rows.map((l) => l.split(/\s+/)[0])).toEqual(['good', 'bad', 'gone']);
    expect(rows[0]).toMatch(/\b3\/3\b/);
    expect(rows[2]).toMatch(/unknown model gone/);
  });

  it('takes cases from a file, and refuses a bad file or no model', async () => {
    const s = setup({ m: 'yes' });
    writeFileSync(join(s.root, 'cases.json'), JSON.stringify([{ prompt: 'ok?', expect: 'yes' }]));
    writeFileSync(join(s.root, 'bad.json'), JSON.stringify([{ expect: 'x' }]));
    expect(await createCli().execute('models', ['bench', 'm', '--cases', 'cases.json'], s.ctx)).toBe(0);
    expect(s.out.find((l) => l.startsWith('m '))).toMatch(/\b1\/1\b/);
    expect(await createCli().execute('models', ['bench', 'm', '--cases', 'bad.json'], s.ctx)).toBe(2);
    expect(await createCli().execute('models', ['bench'], s.ctx)).toBe(2);
    expect(s.err.join('\n')).toMatch(/--cases bad\.json: case 1/);
  });
});

describe('uas models lora', () => {
  it('lists, attaches and detaches on the provider in config', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += String(c)));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${body}`.trim());
        if (req.url === '/v1/models') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ data: [{ id: 'base' }, { id: 'sql', root: '/loras/sql', parent: 'base' }] }));
        } else res.end('Success');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as AddressInfo;
      const s = setup({}, { vllm: { baseUrl: `http://127.0.0.1:${port}/v1` } });
      const cli = createCli();
      expect(await cli.execute('models', ['lora', 'vllm'], s.ctx)).toBe(0);
      expect(await cli.execute('models', ['lora', 'vllm', 'attach', 'sql', '/loras/sql'], s.ctx)).toBe(0);
      expect(await cli.execute('models', ['lora', 'vllm', 'detach', 'sql'], s.ctx)).toBe(0);
      expect(s.out.join('\n')).toMatch(/base\s+\+ sql\s+\(\/loras\/sql\)/);
      expect(seen).toEqual([
        'GET /v1/models',
        'POST /v1/load_lora_adapter {"lora_name":"sql","lora_path":"/loras/sql"}',
        'POST /v1/unload_lora_adapter {"lora_name":"sql"}',
      ]);
      expect(await cli.execute('models', ['lora', 'nope'], s.ctx)).toBe(2);
      expect(await cli.execute('models', ['lora', 'vllm', 'attach', 'sql'], s.ctx)).toBe(2);
    } finally {
      server.close();
    }
  });
});
