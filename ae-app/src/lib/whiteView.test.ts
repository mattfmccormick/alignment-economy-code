// The white view (index.css, html.light) recolors by name. A color it leaves
// out keeps its dark-view value there: white text on a white card, dark grey
// boxes. This reads every page and fails when one uses such a color, or when a
// text color is too faint.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync('src/index.css', 'utf8'); // an import of it is empty under vitest

const pages = import.meta.glob('../**/*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const source = Object.entries(pages).filter(([file]) => !file.includes('.test.')).map(([, text]) => text).join('\n');

/** Fine in both views as they are: backdrops, and strong fills or thin lines. */
const SAME_IN_BOTH = new Set(['black', 'red-600', 'orange-400', 'orange-500']);

const light = css.slice(css.indexOf('html.light {'));
const values = new Map([...light.slice(0, light.indexOf('}')).matchAll(/--color-([\w-]+):\s*(#[0-9A-F]{6})/gi)].map((m) => [m[1], m[2]]));
// The wallet's names (navy...) and the Mining pages' (bg, panel, border, muted...).
const names = '(white|black|navy-dark|navy-light|navy|bg|panel|border|sidebar|muted|teal-dark|teal|gold-dim|gold|red|green|(?:gray|red|green|yellow|amber|orange|blue|slate|emerald)-\\d+)';
const used = (kinds: string) => new Set([...source.matchAll(new RegExp(`(?<![\\w-])(?:${kinds})-${names}(?![\\w-])`, 'g'))].map((m) => m[1]));

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

describe('the white view', () => {
  it('has its own value for every color a page uses', () => {
    const missing = [...used('text|bg|border|stroke|fill|ring|divide|placeholder')].filter((name) => !values.has(name) && !SAME_IN_BOTH.has(name));
    expect(missing).toEqual([]);
  });

  it('keeps every text color readable on the page and on a card', () => {
    const texts = [...used('text')].filter((name) => values.has(name) && name !== 'gray-700' /* an icon */);
    expect(texts.length).toBeGreaterThan(4);
    for (const behind of ['navy-dark', 'navy', 'bg', 'panel']) {
      const faint = texts.filter((name) => contrast(values.get(name)!, values.get(behind)!) < 4.5);
      expect(faint, `on ${behind}`).toEqual([]);
    }
  });

  it('catches white text on a white card', () => {
    expect(contrast('#FFFFFF', values.get('navy')!)).toBeLessThan(4.5);
    expect(contrast('#FFFFFF', values.get('panel')!)).toBeLessThan(4.5);
  });
});
