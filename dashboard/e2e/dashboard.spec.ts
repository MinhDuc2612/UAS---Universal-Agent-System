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

test('approval gate: a task waits, shows why and impact, Approve lets it write', async ({ page, request }) => {
  await page.goto(`/#token=${E2E_KEY}`);
  const started = await request.post('/api/v1/tasks', {
    headers: { authorization: `Bearer ${E2E_KEY}` },
    data: { task: 'edit package.json', model: 'mock' },
  });
  expect(started.status()).toBe(202);

  const gate = page.getByRole('region', { name: 'Waiting for approval' });
  await expect(gate).toContainText('package.json');
  await expect(gate).toContainText('Changes package.json on disk');
  // GET /api/v1/tasks: the waiting task is "blocked" in Active sessions (CC-021).
  await expect(page.getByRole('button', { name: /⏸ blocked edit package\.json/ })).toBeVisible();
  expect(existsSync(join(E2E_ROOT, 'package.json'))).toBe(false);

  await gate.getByRole('button', { name: 'Approve once' }).click();
  await expect(gate).toBeHidden();
  await expect.poll(() => existsSync(join(E2E_ROOT, 'package.json'))).toBe(true);
  expect(readFileSync(join(E2E_ROOT, 'package.json'), 'utf8')).toBe('{}');
});

test('Esc closes the session panel', async ({ page }) => {
  await page.goto(`/#token=${E2E_KEY}`);
  await page.getByRole('navigation').getByRole('button', { name: 'Sessions' }).click();
  const panel = page.getByRole('complementary', { name: 'Session detail' });
  await page.locator('tbody tr').first().click();
  // The session id shows once the detail has loaded.
  await expect(panel.locator('div.mono').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel.getByText('Select a session to view its messages.')).toBeVisible();
});
