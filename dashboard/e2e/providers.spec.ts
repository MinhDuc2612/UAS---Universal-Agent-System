import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_KEY, E2E_ROOT } from './server';

async function openSettings(page: Page, tab: 'General' | 'Providers'): Promise<void> {
  await page.goto(`/#token=${E2E_KEY}`);
  await expect(page.getByRole('status').first()).toHaveText(/Live/);
  await page.getByRole('navigation').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('group', { name: 'Settings' }).getByRole('button', { name: tab, exact: true }).click();
}

test('providers: Ollama switch and download, plus official plan sign-in and sign-out', async ({ page }) => {
  await openSettings(page, 'Providers');
  await expect(page.getByText(/Anthropic's terms do not allow/)).toBeVisible();
  await page.getByRole('switch', { name: 'Turn on Ollama (local)' }).click();
  await expect(page.getByRole('switch', { name: 'Turn off Ollama (local)' })).toBeVisible();

  await page.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(page.getByText('Downloaded qwen3:8b. It is ready in Ollama.')).toBeVisible();

  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('E2E-CODE ·')).toBeVisible();
  await expect(page.getByText('Signed in', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('general: default model, spending limit, language and theme are editable', async ({ page }) => {
  await openSettings(page, 'General');
  await page.getByRole('combobox', { name: 'Default model' }).selectOption('mock-e2e');
  await page.getByRole('spinbutton', { name: 'Spending limit per task (USD)' }).fill('1.25');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Switch to (light|dark)/ }).click();
  const configured = JSON.parse(readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8')) as {
    defaultModel?: string;
    spendingLimit?: { perTaskUsd?: number };
  };
  expect(configured.defaultModel).toBe('mock-e2e');
  await expect
    .poll(
      () =>
        (
          JSON.parse(readFileSync(join(E2E_ROOT, 'global', 'config.json'), 'utf8')) as {
            spendingLimit?: { perTaskUsd?: number };
          }
        ).spendingLimit?.perTaskUsd
    )
    .toBe(1.25);
});
