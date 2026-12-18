import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';

// ── Keyboard and screen reader (WCAG 2.4.1 skip link, 4.1.2 every control has a name) ──

/**
 * A server that answers the health check and nothing else, so each view shows its error state.
 * ponytail: controls that appear only with data (row buttons) are not reached; give a view
 * fixture data here if those need the check too.
 */
function bareServer(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const ok = String(input).endsWith('/health');
      return new Response(JSON.stringify(ok ? { ok: true } : { error: 'not found' }), {
        status: ok ? 200 : 404,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
}

const ROLES = [
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'checkbox',
  'radio',
  'spinbutton',
  'slider',
  'switch',
] as const;

/** Controls that a screen reader reads with no name. */
const unnamed = (): string[] =>
  ROLES.flatMap((role) =>
    screen.queryAllByRole(role, { name: '' }).map((el) => `${role}: ${el.outerHTML.slice(0, 120)}`)
  );

describe('CC-010 a11y: keyboard and screen reader', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('the first Tab stop is a link that skips to the main content', () => {
    bareServer();
    render(<App />);
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip).toHaveAttribute('href', '#main');
    expect(document.getElementById('main')?.tagName).toBe('MAIN');
    expect(document.querySelector('a[href], button, input, select, textarea')).toBe(skip);
  });

  it('every control on every page has a name (6 entries, their tabs)', async () => {
    bareServer();
    render(<App />);
    const entries = within(await screen.findByRole('navigation')).getAllByRole('button');
    expect(entries).toHaveLength(6);
    const problems: string[] = [];
    let pages = 0;
    for (const entry of entries) {
      fireEvent.click(entry);
      const label = entry.textContent ?? '';
      const tabs = screen.queryByRole('group', { name: label });
      for (const tab of tabs !== null ? within(tabs).getAllByRole('button') : [entry]) {
        fireEvent.click(tab);
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
        problems.push(...unnamed().map((p) => `${label} › ${tab.textContent ?? ''}, ${p}`));
        pages += 1;
      }
    }
    expect(pages).toBe(14); // the 12 old pages + Settings › General + Settings › Providers
    expect(problems).toEqual([]);
  });
});
