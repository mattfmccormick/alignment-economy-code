import type { ClipboardEvent, ChangeEvent } from 'react';
import { groupAmount, tidyAmount } from '../lib/formatting';

// The box to type an amount of points in. It shows commas while you type and
// two decimals when you leave it ("1,400,000.00"); the page around it always
// gets the plain number ("1400000.00"), which is what Number and toBaseUnits
// read.

/** Points have eight decimals. */
const PLAIN = /^\d*(\.\d{0,8})?$/;
/** A whole amount as people write or copy it, commas only where they belong. */
const WRITTEN = /^(\d+|\d{1,3}(,\d{3})+)?(\.\d*)?$/;

/** What is typed, without commas, or null when it is not an amount. */
function plain(typed: string): string | null {
  const text = typed.replace(/,/g, '');
  if (!PLAIN.test(text)) return null;
  const [whole, decimals] = text.split('.');
  const digits = whole.replace(/^0+(?=\d)/, '') || (decimals === undefined ? '' : '0');
  return decimals === undefined ? digits : `${digits}.${decimals}`;
}

export function AmountInput({ value, onChange, className, id }: {
  value: string;
  onChange: (plain: string) => void;
  className?: string;
  /** For a <label htmlFor>. */
  id?: string;
}) {
  function typed(e: ChangeEvent<HTMLInputElement>) {
    const box = e.target;
    const next = plain(box.value) ?? value;
    const shown = groupAmount(next);
    // The commas move while typing, so the cursor keeps the same digits to its
    // right instead of jumping to the end.
    const count = (text: string) => text.replace(/,/g, '').length;
    const after = count(box.value.slice(box.selectionStart ?? box.value.length));
    let cursor = shown.length;
    while (cursor > 0 && count(shown.slice(cursor)) < after) cursor--;
    // Next to a comma: on the side the next Backspace (or Delete) finds a digit.
    const forward = (e.nativeEvent as InputEvent).inputType === 'deleteContentForward';
    if (!forward && shown[cursor - 1] === ',') cursor--;
    box.value = shown;
    box.setSelectionRange(cursor, cursor);
    if (next !== value) onChange(next);
  }

  // "1.400.000,00" or "12 points" would come out as another amount once the
  // commas are taken out, so anything not written like an amount is not pasted.
  function pasted(e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text').trim();
    if (!WRITTEN.test(text)) e.preventDefault();
  }

  return (
    <input
      id={id}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={groupAmount(value)}
      onChange={typed}
      onPaste={pasted}
      onBlur={() => { if (tidyAmount(value) !== value) onChange(tidyAmount(value)); }}
      placeholder="0.00"
      className={className}
    />
  );
}
