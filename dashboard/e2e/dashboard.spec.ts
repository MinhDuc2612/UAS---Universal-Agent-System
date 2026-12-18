/**
 * Dashboard E2E (CC-002, Phase 3 box): the token link, the key error, the
 * approval gate end to end, and Esc on the session panel.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_KEY, E2E_ROOT } from './server';

test('the token link opens the dashboard, and the key leaves the address bar', async ({ page }) => {
  await page.goto(`/#token=${E2E_KEY}`);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByRole('heading', { name: 'Resources' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'uas doctor' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Checks \d+\/\d+/ })).toBeVisible();
  await page.getByRole('button', { name: /^Cost \$/ }).click();
  await expect(page.getByText('Spent since start')).toBeVisible();
});

test('without the key, the page says how to get in', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText(/open the dashboard link/).first()).toBeVisible();
});

test('a new link pasted into an open tab is read, not the old key', async ({ page }) => {
  await page.goto('/#token=key-from-the-last-start');
  await expect(page.getByText(/UAS API 401/).first()).toBeVisible();
  await page.goto(`/#token=${E2E_KEY}`); // only the # changes: the browser alone does not load the page
  await expect(page.getByRole('button', { name: /^Checks \d+\/\d+/ })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');
});

test('approval gate: a task waits, shows why and impact, Approve lets it write', async ({ page, request }) => {
  await page.goto(`/#token=${E2E_KEY}`);
  const started = await request.post('/api/v1/tasks', {
    headers: { authorization: `Bearer ${E2E_KEY}` },
    data: { task: 'edit package.json', model: 'mock' },
  });
  expect(started.status()).toBe(202);

  // CC-022: the gate banner names the call; Review & decide opens the session panel with the gate.
  const banner = page.getByRole('region', { name: 'Waiting for approval' });
  await expect(banner).toContainText('file write');
  await expect(banner).toContainText('package.json');
  // Phase 7e: the banner touches the header, as in the design (no gap above it).
  const head = await page.locator('header.topbar').boundingBox();
  const box = await banner.boundingBox();
  expect(box?.y).toBeCloseTo((head?.y ?? 0) + (head?.height ?? 0), 0);
  // GET /api/v1/tasks: the waiting task is "blocked" in Active sessions (CC-021).
  await expect(page.getByRole('button', { name: /⏸ blocked edit package\.json/ })).toBeVisible();
  await expect(page.getByRole('navigation').getByRole('button', { name: 'Sessions 1 blocked' })).toBeVisible();
  await banner.getByRole('button', { name: 'Review & decide' }).click();
  const panel = page.getByRole('complementary', { name: 'Session detail' });
  const gate = panel.getByRole('group', { name: 'Waiting for approval' });
  await expect(gate).toContainText('Changes package.json on disk');
  expect(existsSync(join(E2E_ROOT, 'package.json'))).toBe(false);

  await gate.getByRole('button', { name: 'Approve once' }).click();
  await expect(page.getByText('Approved. Session resumed')).toBeVisible();
  await expect(banner).toBeHidden();
  await expect.poll(() => existsSync(join(E2E_ROOT, 'package.json'))).toBe(true);
  expect(readFileSync(join(E2E_ROOT, 'package.json'), 'utf8')).toBe('{}');
  // The trace is the task's run (GET /api/v1/runs/<taskId>): the write call is in it.
  await expect(panel.getByText('write package.json')).toBeVisible();
});

test('Esc closes the session panel', async ({ page, request }) => {
  await request.post('/api/v1/tasks', {
    headers: { authorization: `Bearer ${E2E_KEY}` },
    data: { task: 'e2e esc check', model: 'mock' },
  });
  await page.goto(`/#token=${E2E_KEY}`);
  await page.getByRole('navigation').getByRole('button', { name: 'Sessions' }).click();
  await page
    .getByRole('button', { name: /e2e esc check/ })
    .first()
    .click();
  const panel = page.getByRole('complementary', { name: 'Session detail' });
  await expect(panel.getByText('e2e esc check').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('below 1200 px the 4 Status tiles wrap to 2×2 (Phase 7e)', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto(`/#token=${E2E_KEY}`);
  const cells = page.getByRole('group', { name: 'Summary' }).locator('.cell');
  await expect(cells).toHaveCount(4);
  const first = await cells.nth(0).boundingBox();
  const third = await cells.nth(2).boundingBox();
  expect(third?.y ?? 0).toBeGreaterThan(first?.y ?? 0);
});
