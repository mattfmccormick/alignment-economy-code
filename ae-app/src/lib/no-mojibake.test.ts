import { describe, it, expect } from 'vitest';

// Text that was saved as UTF-8, read back as Windows-1252 and saved again shows
// up as two or three garbage characters (a capital A or a small a with an
// accent, then a symbol) instead of the one character meant. The wallet's
// onboarding screens shipped a few of these (a loading dot, an arrow, a check
// mark and a separator). This keeps them from coming back: every source and
// translation file is read as text and checked for the pattern.

// A UTF-8 lead byte for Latin-1 or common symbols (0xC2, 0xC3, 0xE2) shown as
// its Windows-1252 character, followed by a continuation byte (0x80 to 0xBF)
// shown the same way.
const LEAD = '\\u00c2\\u00c3\\u00e2';
const CONTINUATION =
  '\\u20ac\\u201a\\u0192\\u201e\\u2026\\u2020\\u2021\\u02c6\\u2030\\u0160\\u2039\\u0152\\u017d' +
  '\\u2018\\u2019\\u201c\\u201d\\u2022\\u2013\\u2014\\u02dc\\u2122\\u0161\\u203a\\u0153\\u017e\\u0178' +
  '\\u00a0-\\u00bf';
const MOJIBAKE = new RegExp(`[${LEAD}][${CONTINUATION}]`);

const files = import.meta.glob('../**/*.{ts,tsx,json}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('source text encoding', () => {
  it('reads the source files', () => {
    expect(Object.keys(files).length).toBeGreaterThan(20);
    expect(Object.keys(files)).toContain('../pages/Onboarding.tsx');
  });

  it('has no garbled characters (UTF-8 read as Windows-1252)', () => {
    const garbled: string[] = [];
    for (const [path, text] of Object.entries(files)) {
      text.split(/\r?\n/).forEach((line, i) => {
        const m = MOJIBAKE.exec(line);
        if (m) garbled.push(`${path}:${i + 1}: ${JSON.stringify(line.slice(Math.max(0, m.index - 20), m.index + 20))}`);
      });
    }
    expect(garbled).toEqual([]);
  });
});
