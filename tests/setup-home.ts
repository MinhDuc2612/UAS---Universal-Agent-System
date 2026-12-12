/**
 * Tests must never read or write the developer's real ~/.uas (config, kill
 * switch, tokens): every test file gets its own empty HOME.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const realHome = homedir();
process.env['DOCKER_CONFIG'] ??= join(realHome, '.docker'); // keep the Docker context for sandbox tests
// Keep Playwright's browsers (browser-tool test); its default cache is under HOME.
const cache =
  process.platform === 'darwin' ? 'Library/Caches' : process.platform === 'win32' ? 'AppData/Local' : '.cache';
process.env['PLAYWRIGHT_BROWSERS_PATH'] ??= join(realHome, cache, 'ms-playwright');
for (const key of Object.keys(process.env)) if (key.startsWith('UAS_')) delete process.env[key];
for (const who of ['AUTHOR', 'COMMITTER']) {
  process.env[`GIT_${who}_NAME`] ??= 'UAS Test';
  process.env[`GIT_${who}_EMAIL`] ??= 'test@uas.invalid';
}
const home = mkdtempSync(join(tmpdir(), 'uas-test-home-'));
process.env['HOME'] = home;

afterAll(() => rmSync(home, { recursive: true, force: true }));
