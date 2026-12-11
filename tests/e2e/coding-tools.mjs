/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs `claude`, `codex` and `opencode` on the PATH; a missing one is
// skipped. No login, no cost: all models are a fake server in this script, and HOME is a temporary folder.
//   npm run compile
//   node tests/e2e/coding-tools.mjs              # add a number: UAS's model waits that many seconds (time limits)
// IP-007..IP-009: the real tool reads the settings `uas connect` wrote, starts `uas mcp`, calls `run_task`, shows the
// question of UAS, and its model gets the answer and the diff. (Cursor and VS Code use the same file form and server.)
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const slowMs = Number(process.argv[2] ?? 0) * 1000;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'uas-coding-tools-')));
const home = join(root, 'home');
const cli = resolve('dist/src/control/cli/main.js');
let fails = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : `\n${String(detail).slice(-1500)}`}`);
  if (!ok) fails++;
};

// ── The fake models ─────────────────────────────────────────────────────────
const TASK = { task: 'Write hello.txt' };
const HELLO = 'hello from UAS\n';
/** What `run_task` gave back to the tool's model. */
let toolResult;

/** Two steps for every model: call the tool, then finish with the result. */
const chat = (body, name, args) => {
  const last = body.messages.at(-1);
  if (last.role === 'tool') {
    if (name.endsWith('run_task')) toolResult = JSON.stringify(last.content);
    return { content: 'Done: the file is written.' };
  }
  if (!body.tools?.some((t) => t.function.name === name)) return { content: 'ok' };
  const call = { id: 'call_1', type: 'function', function: { name, arguments: JSON.stringify(args) } };
  return { content: '', tool_calls: [call] };
};
const completion = (message, stream) => {
  const base = {
    id: 'c',
    created: 1,
    model: 'fake',
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
  const finish_reason = message.tool_calls === undefined ? 'stop' : 'tool_calls';
  if (!stream) return { ...base, choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }] };
  const delta = { role: 'assistant', ...message, tool_calls: message.tool_calls?.map((c, index) => ({ index, ...c })) };
  const chunk = { ...base, object: 'chat.completion.chunk' };
  return [
    { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason }] },
  ];
};

const models = {
  uas: async (body) => {
    await new Promise((r) => setTimeout(r, slowMs));
    return completion(chat(body, 'write', { path: 'hello.txt', content: HELLO }), body.stream);
  },
  opencode: (body) => completion(chat(body, 'uas_run_task', TASK), body.stream),
  claude: (body) => {
    const blocks = [body.messages.at(-1).content].flat();
    const result = blocks.find((b) => b.type === 'tool_result');
    if (result !== undefined) toolResult = JSON.stringify(result.content);
    const name = 'mcp__uas__run_task';
    const call = result === undefined && body.tools?.some((t) => t.name === name);
    const usage = { input_tokens: 1, output_tokens: 1 };
    const [block, delta] = call
      ? [
          { type: 'tool_use', id: 'toolu_1', name, input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(TASK) },
        ]
      : [
          { type: 'text', text: '' },
          { type: 'text_delta', text: 'ok' },
        ];
    const message = { id: 'm', type: 'message', role: 'assistant', model: 'fake', content: [], usage };
    return [
      { type: 'message_start', message: { ...message, stop_reason: null, stop_sequence: null } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ];
  },
  codex: (body) => {
    const result = body.input.findLast((i) => i.type === 'function_call_output');
    if (result !== undefined) toolResult = JSON.stringify(result.output);
    const group = body.tools?.find((t) => t.tools?.some((x) => x.name === 'run_task'));
    const name = group ? 'run_task' : body.tools?.find((t) => t.name?.endsWith('run_task'))?.name;
    const call = {
      type: 'function_call',
      call_id: 'call_1',
      name,
      namespace: group?.name,
      arguments: JSON.stringify(TASK),
    };
    const text = { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] };
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    return [
      { type: 'response.created', response: { id: 'r' } },
      { type: 'response.output_item.done', output_index: 0, item: result === undefined && name ? call : text },
      { type: 'response.completed', response: { id: 'r', usage } },
    ];
  },
};
const server = createServer(async (req, res) => {
  let text = '';
  for await (const part of req) text += part;
  const who = req.url.split('/')[1];
  if (req.method !== 'POST' || req.url.includes('count_tokens') || models[who] === undefined) {
    res.writeHead(req.method === 'POST' ? 404 : 200, { 'content-type': 'application/json' });
    return res.end('{"data":[],"models":[]}');
  }
  const answer = await models[who](JSON.parse(text));
  if (!Array.isArray(answer)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(answer));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of answer) res.write(`${e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`);
  res.end(who === 'opencode' || who === 'uas' ? 'data: [DONE]\n\n' : '');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ── Running the tools ───────────────────────────────────────────────────────
const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, TERM: 'dumb', HOME: home };
mkdirSync(join(home, '.uas'), { recursive: true });
writeFileSync(
  join(home, '.uas', 'config.json'),
  JSON.stringify({ providers: { openai: { apiKey: 'fake', baseUrl: `${base}/uas` } }, defaultModel: 'gpt-4o' })
);
/** Run a program and give back all its output. `onStart` and `onLine` can talk to it; without them stdin is closed. */
const run = (cwd, command, args, { vars = {}, onStart, onLine = () => {} } = {}) =>
  new Promise((done) => {
    const child = spawn(command, args, { cwd, env: { ...env, ...vars }, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000 + 3 * slowMs);
    let all = '';
    createInterface({ input: child.stdout }).on('line', (line) => {
      all += `${line}\n`;
      onLine(line, child.stdin);
    });
    child.stderr.on('data', (d) => (all += d));
    child.on('close', () => {
      clearTimeout(timer);
      done(all);
    });
    if (onStart === undefined) child.stdin.end();
    else onStart(child.stdin);
  });
const installed = (tool) => {
  if (spawnSync(tool, ['--version'], { stdio: 'ignore' }).status === 0) return true;
  console.log(`SKIP ${tool} is not installed`);
  return false;
};
/** A new project with `uas connect <tool>` done in it. */
const project = (name, tool, flags = [], files = {}) => {
  const dir = join(root, name);
  mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'connect', tool, ...flags], { cwd: dir, env });
  check(status === 0, `${name}: uas connect ${[tool, ...flags].join(' ')}`, `${stdout}${stderr}`);
  toolResult = undefined;
  return dir;
};
const checkDone = (name, dir, output) => {
  const file = join(dir, 'hello.txt');
  check(existsSync(file) && readFileSync(file, 'utf8') === HELLO, `${name}: UAS wrote the file`, output);
  check(toolResult?.includes('Done: the file is written.'), `${name}: its model got the answer`, toolResult ?? output);
  check(toolResult?.includes('+hello from UAS'), `${name}: its model got the diff`, toolResult ?? output);
};
const QUESTION = 'UAS wants to write hello.txt';
const ALLOW = { action: 'accept', content: { decision: 'Allow once' } };

try {
  if (installed('claude')) {
    const dir = project('Claude Code', 'claude-code');
    const asked = join(root, 'asked.json');
    const answer = JSON.stringify({ hookSpecificOutput: { hookEventName: 'Elicitation', ...ALLOW } });
    writeFileSync(join(root, 'answer.sh'), `cat > '${asked}'\necho '${answer}'\n`);
    const hooks = { Elicitation: [{ hooks: [{ type: 'command', command: `sh '${join(root, 'answer.sh')}'` }] }] };
    const settings = ['--settings', JSON.stringify({ hooks }), '--allowedTools', 'mcp__uas__run_task'];
    const out = await run(
      dir,
      'claude',
      ['-p', 'go', '--mcp-config', '.mcp.json', '--strict-mcp-config', ...settings],
      {
        vars: { ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: `${base}/claude`, ENABLE_TOOL_SEARCH: 'false' },
      }
    );
    const question = existsSync(asked) ? readFileSync(asked, 'utf8') : '';
    check(question.includes(QUESTION), 'Claude Code: shows the question of UAS', out);
    checkDone('Claude Code', dir, out);
  }

  if (installed('codex')) {
    const dir = project('Codex', 'codex');
    mkdirSync(join(home, '.codex'));
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      `model = "fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${base}/codex/v1"\n` +
        `wire_api = "responses"\n[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`
    );
    const questions = [];
    // `codex app-server` is the engine behind Codex's own windows; this script is the window.
    const out = await run(dir, 'codex', ['app-server'], {
      onStart: (stdin) =>
        stdin.write('{"id":1,"method":"initialize","params":{"clientInfo":{"name":"check","version":"1"}}}\n'),
      onLine: (line, stdin) => {
        const m = JSON.parse(line);
        const send = (message) => stdin.write(`${JSON.stringify(message)}\n`);
        if (m.method === 'mcpServer/elicitation/request') {
          questions.push(JSON.stringify(m.params));
          send({ id: m.id, result: questions.at(-1).includes(QUESTION) ? ALLOW : { action: 'accept', content: {} } });
        } else if (m.method === 'turn/completed') stdin.end();
        else if (m.method === undefined && m.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'thread/start', params: { cwd: dir } });
        } else if (m.method === undefined && m.id === 2) {
          const input = [{ type: 'text', text: 'go', textElements: [] }];
          send({ id: 3, method: 'turn/start', params: { threadId: m.result?.thread.id, input } });
        }
      },
    });
    check(
      questions.some((q) => q.includes(QUESTION)),
      'Codex: shows the question of UAS',
      out
    );
    checkDone('Codex', dir, out);
  }

  if (installed('opencode')) {
    const options = { baseURL: `${base}/opencode/v1` };
    const provider = { fake: { npm: '@ai-sdk/openai-compatible', options, models: { coder: {} } } };
    const files = { 'opencode.json': JSON.stringify({ provider }) };
    const args = ['run', '--model', 'fake/coder', 'go'];
    const closed = project('OpenCode', 'opencode', [], files);
    const refused = await run(closed, 'opencode', args);
    check(!existsSync(join(closed, 'hello.txt')), 'OpenCode: no file change without --allow-edits', refused);
    check(toolResult?.includes('--allow-edits'), 'OpenCode: its model gets told why', toolResult ?? refused);
    const open = project('OpenCode (allowed)', 'opencode', ['--allow-edits'], files);
    checkDone('OpenCode (allowed)', open, await run(open, 'opencode', args));
  }
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exitCode = fails === 0 ? 0 : 1;
