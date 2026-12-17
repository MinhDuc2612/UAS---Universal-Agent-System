/**
 * Dashboard E2E for the advanced views (CC-004 … CC-009, Phase 3 P1): a real
 * browser against the real UAS API server (e2e/server.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_KEY, E2E_ROOT } from './server';

/** Opens a sidebar entry, then one of its tabs when given (Phase 7e: 6 entries; the other pages are tabs). */
async function open(page: Page, entry: string, tab?: string): Promise<void> {
  await page.goto(`/#token=${E2E_KEY}`);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  await page.getByRole('navigation').getByRole('button', { name: entry, exact: true }).click();
  if (tab !== undefined)
    await page.getByRole('group', { name: entry }).getByRole('button', { name: tab, exact: true }).click();
}

test('workflow: tasks run, the gate waits with their output, Approve completes it', async ({ page }) => {
  await open(page, 'Agents', 'Workflows');
  await page.getByRole('button', { name: '+ New workflow' }).click();
  await page.getByLabel('Name', { exact: true }).fill('e2e-flow');
  await page.getByLabel(/^Stage 1/).fill('task A\ntask B');
  await page.getByRole('button', { name: '+ Approval gate' }).click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();

  const panel = page.getByRole('complementary', { name: 'Workflow detail' });
  const gate = panel.getByRole('group', { name: 'Gate decision' });
  await expect(gate).toContainText('done: task A');
  await expect(gate).toContainText('done: task B');
  await gate.getByRole('button', { name: 'Approve' }).click();
  await expect(gate).toBeHidden();
  await expect(panel.getByText('completed', { exact: true })).toBeVisible();
});

test('memory: add, read, replace with a new version, search', async ({ page }) => {
  await open(page, 'Project', 'Memory');
  // Phase 7e: no empty side box; the panel shows once a memory is picked.
  await expect(page.getByRole('complementary', { name: 'Memory detail' })).toBeHidden();
  await page.getByRole('button', { name: '+ Add memory' }).click();
  await page.getByLabel('Title').fill('E2E uses pnpm');
  await page.getByLabel('Body (Markdown)').fill('We use pnpm for installs.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();

  const panel = page.getByRole('complementary', { name: 'Memory detail' });
  await expect(panel.locator('pre')).toContainText('We use pnpm for installs.');
  await panel.getByRole('button', { name: 'Replace with new version' }).click();
  await page.getByLabel('Body (Markdown)').fill('We use npm now.');
  await page.getByRole('button', { name: 'Save new version' }).click();
  await expect(panel.locator('pre')).toContainText('We use npm now.');
  // The vault is create-only: the old version stays, marked superseded.
  await expect(page.getByRole('button', { name: /E2E uses pnpm.*superseded/ })).toBeVisible();

  // Search covers active memories only: the old version's words no longer match.
  await page.getByLabel('Search memory').fill('installs');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('No matches.')).toBeVisible();
  await page.getByLabel('Search memory').fill('npm');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('Match', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /E2E uses pnpm/ }).first()).toBeVisible();
});

test('monitor: a run shows in the list and its trace opens', async ({ page, request }) => {
  const started = await request.post('/api/v1/tasks', {
    headers: { authorization: `Bearer ${E2E_KEY}` },
    data: { task: 'e2e monitor run', model: 'mock' },
  });
  expect(started.status()).toBe(202);
  await open(page, 'Project', 'Monitor');
  await page.getByRole('button', { name: /e2e monitor run/ }).click();
  const trace = page.getByRole('complementary', { name: 'Run trace' });
  await expect(trace.getByText('run.start', { exact: true })).toBeVisible();
  await expect(trace.getByText('run.end', { exact: true })).toBeVisible({ timeout: 10_000 });
});

test('agents: save an agent, then start a task as it', async ({ page }) => {
  await open(page, 'Agents');
  await page.getByRole('button', { name: '+ New agent' }).click();
  await page.getByLabel(/^Id/).fill('e2e-reviewer');
  await page.getByLabel('Name', { exact: true }).fill('E2E Reviewer');
  await page.getByLabel(/^System prompt/).fill('Review only.');
  await page.getByRole('button', { name: 'Save agent' }).click();
  await expect(page.getByText('e2e-reviewer', { exact: true })).toBeVisible();

  // Start on the agent's row picks it for the task form; Run starts the task.
  await page.getByRole('button', { name: 'Start e2e-reviewer' }).click();
  await expect(page.getByLabel('Agent (optional)')).toHaveValue('e2e-reviewer');
  await page.getByLabel('Task', { exact: true }).fill('e2e agent task');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.getByText(/^Started task_/)).toBeVisible();
});

test('models: Set active and Save routing write the config file and say to restart', async ({ page }) => {
  await open(page, 'Models');
  const configured = (): { defaultModel?: string } =>
    JSON.parse(readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8')) as { defaultModel?: string };
  await page.getByRole('button', { name: 'Set active mock-e2e' }).click();
  await expect(page.getByText(/^Default model saved: mock-e2e/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Set active mock-e2e' })).toHaveText('✓ After restart');
  expect(configured().defaultModel).toBe('mock-e2e');

  await page.getByText('Advanced', { exact: true }).click(); // Phase 7e: the routing editor is folded away
  await page.getByLabel('Default model').fill('mock:e2e');
  await page.getByRole('button', { name: 'Save routing' }).click();
  await expect(page.getByText(/Restart `uas serve` to apply/)).toBeVisible();
  expect(configured().defaultModel).toBe('mock:e2e');
});

test('models: Add model creates a provider without terminal or JSON editing', async ({ page }) => {
  await open(page, 'Models');
  await page.getByRole('button', { name: '+ Add model' }).click();
  const panel = page.getByRole('complementary', { name: 'Add model' });
  await panel.getByLabel('Provider', { exact: true }).selectOption('new');
  await panel.getByLabel('Provider name').fill('E2E NIM');
  await panel.getByLabel('OpenAI-compatible endpoint').fill('http://127.0.0.1:9/v1');
  await panel.getByLabel('API key (optional)').fill('e2e-not-a-real-secret');
  await panel.getByLabel('Model IDs (one per line)').fill('e2e/model-a');
  await panel.getByRole('button', { name: 'Add models', exact: true }).click();

  const provider = page.getByRole('region', { name: 'E2E NIM' });
  await expect(provider).toBeVisible();
  await expect(provider.getByText('e2e/model-a', { exact: true })).toBeVisible();
  const configured = readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8');
  expect(configured).toContain('e2e-nim');
  expect(configured).not.toContain('e2e-not-a-real-secret');
});

test('project: worktrees state and two-step session delete; permissions load', async ({ page }) => {
  await open(page, 'Project');
  await expect(page.getByText('uas-dashboard-e2e').first()).toBeVisible();
  await expect(page.getByText('No git worktrees (not a git repo).')).toBeVisible();

  const rows = page.locator('[data-session]');
  await expect(rows.first()).toBeVisible();
  const before = await rows.count();
  await page.getByRole('button', { name: 'Delete', exact: true }).first().click();
  await expect(rows).toHaveCount(before); // first click only asks to confirm
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(rows).toHaveCount(before - 1);

  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: 'Permissions', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Permission rules (by layer)' })).toBeVisible();
  await expect(page.getByText('package.json').first()).toBeVisible();
});
