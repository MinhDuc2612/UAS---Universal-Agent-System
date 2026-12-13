/**
 * CC-010 a11y: every colour the dashboard uses for text has at least 4.5:1
 * contrast on every background, in both themes (WCAG 2.2 AA, 1.4.3). The text
 * colours are read from the CSS itself, so a new `color: var(--x)` is checked too.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync('dashboard/src/styles.css', 'utf8');

/** The colour tokens of one theme block. */
function theme(name: 'dark' | 'light'): Record<string, string> {
  const block = new RegExp(`\\[data-theme='${name}'\\]\\s*\\{([^}]*)\\}`).exec(styles)?.[1] ?? '';
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]));
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** `share` of colour `a` over `b`, as `color-mix(in srgb, a share, transparent)` on `b` shows it. */
function mix(a: string, b: string, share: number): string {
  const part = (i: number): string =>
    Math.round(parseInt(a.slice(i, i + 2), 16) * share + parseInt(b.slice(i, i + 2), 16) * (1 - share))
      .toString(16)
      .padStart(2, '0');
  return `#${part(1)}${part(3)}${part(5)}`;
}

/** Every token the CSS uses as a text colour (white-on-accent is checked on its own). */
const TEXT = [...new Set([...styles.matchAll(/^\s*color: var\(--([\w-]+)\)/gm)].map((m) => m[1]!))].filter(
  (token) => token !== 'accent-contrast'
);

describe('CC-010 a11y: dashboard text contrast', () => {
  it.each(['dark', 'light'] as const)('every text colour has 4.5:1 on every background (%s theme)', (name) => {
    const t = theme(name);
    expect(TEXT.length).toBeGreaterThan(3);
    expect(TEXT.filter((token) => t[token] === undefined)).toEqual([]);
    const pairs: Array<[string, string, string]> = [
      ...TEXT.flatMap((fg) => ['bg', 'bg-elev', 'bg-elev-2'].map((bg): [string, string, string] => [fg, bg, t[bg]!])),
      ['accent-contrast', 'accent', t['accent']!],
      ['warn', 'the banner', mix(t['warn']!, t['bg']!, 0.1)], // .banner: warn text on a 10% warn tint
    ];
    const low = pairs
      .map(([fg, bgName, bg]) => ({ pair: `${fg} on ${bgName}`, ratio: Math.round(contrast(t[fg]!, bg) * 100) / 100 }))
      .filter((p) => p.ratio < 4.5);
    expect(low).toEqual([]);
  });

  it('each theme sets color-scheme, so scrollbars and form controls follow the chosen theme', () => {
    for (const name of ['dark', 'light'] as const) {
      const block = new RegExp(`\\[data-theme='${name}'\\]\\s*\\{([^}]*)\\}`).exec(styles)?.[1] ?? '';
      expect(block).toContain(`color-scheme: ${name};`);
    }
  });
});
