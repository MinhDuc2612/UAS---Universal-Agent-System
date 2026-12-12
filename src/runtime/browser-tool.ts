/**
 * UAS — `browser` tool (IN-013): open a web page in headless Chromium
 * (Playwright), optionally click / fill / wait, and give the model the page's
 * final URL, title and visible text.
 *
 * Safety:
 * - Network is denied unless the policy allows it. The executor checks the
 *   tool's own URL (kind `network`); every request the page then makes is
 *   checked here too, so a page cannot load from or post to a host the
 *   policy does not allow. Such requests are aborted and listed.
 * - Text typed into a page leaves the machine: it is checked against the
 *   classified files first (SG-013).
 *
 * Playwright is optional; it loads on first use:
 *   npm i playwright && npx playwright install chromium
 */
import { createRequire } from 'node:module';
import { classifiedLeaks } from '../security/classification.js';
import type { Tool, ToolResult } from './tool-executor.js';

/** Most text given back to the model, in characters. */
const MAX_TEXT = 20_000;
const STEP_TIMEOUT_MS = 15_000;
const PLAYWRIGHT: string = 'playwright';

// The few Playwright calls used here, so the type check needs no Playwright types.
interface Route {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}
interface Page {
  route(pattern: string, handler: (route: Route) => Promise<void>): Promise<void>;
  goto(url: string, options: { timeout: number; waitUntil: 'load' }): Promise<unknown>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  fill(selector: string, text: string, options: { timeout: number }): Promise<void>;
  waitForSelector(selector: string, options: { timeout: number }): Promise<unknown>;
  waitForLoadState(state: 'load', options: { timeout: number }): Promise<void>;
  title(): Promise<string>;
  url(): string;
  innerText(selector: string): Promise<string>;
}
interface Browser {
  newPage(): Promise<Page>;
  close(): Promise<void>;
}
interface Playwright {
  chromium: { launch(options: { headless: boolean }): Promise<Browser> };
}

type Step = { click: string } | { fill: string; text: string } | { wait: string };

/** Is Playwright installed? The tool is offered only then. */
export function playwrightInstalled(): boolean {
  try {
    createRequire(import.meta.url).resolve(PLAYWRIGHT);
    return true;
  } catch {
    return false;
  }
}

function parseSteps(raw: unknown): Step[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return '`steps` must be a list';
  const steps: Step[] = [];
  for (const s of raw as Record<string, unknown>[]) {
    if (typeof s?.['click'] === 'string') steps.push({ click: s['click'] });
    else if (typeof s?.['fill'] === 'string' && typeof s['text'] === 'string')
      steps.push({ fill: s['fill'], text: s['text'] });
    else if (typeof s?.['wait'] === 'string') steps.push({ wait: s['wait'] });
    else return `bad step ${JSON.stringify(s)}: use {click: selector}, {fill: selector, text} or {wait: selector}`;
  }
  return steps;
}

const fail = (error: string): ToolResult => ({ ok: false, output: '', error: `browser: ${error}` });

export const browserTool: Tool = {
  name: 'browser',
  description:
    'Open a web page in a headless browser, optionally click, fill or wait for elements (CSS selectors), and return the final URL, the title and the visible text. Only hosts the policy allows are reached.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL to open.' },
      steps: {
        type: 'array',
        description:
          'Optional actions, in order: {"click": selector}, {"fill": selector, "text": "..."}, {"wait": selector}.',
        items: { type: 'object' },
      },
    },
    required: ['url'],
  },
  operation: (input) => ({ kind: 'network', target: pageUrl(input['url']) ?? String(input['url']), action: 'browse' }),
  async execute(input, ctx) {
    const url = pageUrl(input['url']);
    if (url === undefined) return fail('`url` must be an http or https URL');
    const steps = parseSteps(input['steps']);
    if (typeof steps === 'string') return fail(steps);
    // SG-013: typed text goes to the site. Refuse before anything is sent.
    for (const step of steps) {
      if (!('text' in step)) continue;
      const leaks = classifiedLeaks({ text: step.text }, new URL(url).origin);
      if (leaks.length > 0)
        return fail(
          `refused to type text from classified files (${leaks.map((l) => `${l.path}: ${l.level}`).join(', ')})`
        );
    }

    let playwright: Playwright;
    try {
      playwright = (await import(PLAYWRIGHT)) as Playwright;
    } catch {
      return fail('Playwright is not installed. Run: npm i playwright && npx playwright install chromium');
    }
    let browser: Browser;
    try {
      browser = await playwright.chromium.launch({ headless: true });
    } catch (err) {
      return fail(`cannot start Chromium (${errText(err)}). Run: npx playwright install chromium`);
    }
    const stop = (): void => void browser.close().catch(() => undefined);
    ctx.signal?.addEventListener('abort', stop, { once: true });

    // The page's own URL was allowed by the executor (maybe a one-time approval).
    const allowed = (u: string): boolean => u === url || (ctx.canReach?.(u) ?? false);
    const blocked: string[] = [];
    try {
      const page = await browser.newPage();
      await page.route('**/*', (route) => {
        const u = route.request().url();
        if (allowed(u)) return route.continue();
        blocked.push(u);
        return route.abort('blockedbyclient');
      });
      await page.goto(url, { timeout: STEP_TIMEOUT_MS, waitUntil: 'load' });
      for (const step of steps) {
        const options = { timeout: STEP_TIMEOUT_MS };
        if ('click' in step) await page.click(step.click, options);
        else if ('fill' in step) await page.fill(step.fill, step.text, options);
        else await page.waitForSelector(step.wait, options);
      }
      await page.waitForLoadState('load', { timeout: STEP_TIMEOUT_MS });
      // ponytail: a redirect is not routed, so the final page is checked after the fact.
      if (!allowed(page.url())) return fail(`the page moved to ${page.url()}, which the policy does not allow`);
      const text = (await page.innerText('body')).slice(0, MAX_TEXT);
      const lines = [`url: ${page.url()}`, `title: ${await page.title()}`];
      if (blocked.length > 0)
        lines.push(`blocked (not allowed by policy): ${[...new Set(blocked)].slice(0, 10).join(', ')}`);
      return { ok: true, output: `${lines.join('\n')}\n\n${text}` };
    } catch (err) {
      return fail(errText(err));
    } finally {
      ctx.signal?.removeEventListener('abort', stop);
      await browser.close().catch(() => undefined);
    }
  },
};

/** The input as a normalized http(s) URL, or undefined. */
function pageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0] ?? '';
}
