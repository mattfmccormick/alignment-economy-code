import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AmountInput } from './AmountInput';

// What the person sees in the box, and what the page around it gets.
function Page({ start = '' }: { start?: string }) {
  const [amount, setAmount] = useState(start);
  return (
    <>
      <AmountInput value={amount} onChange={setAmount} />
      <output>{amount}</output>
    </>
  );
}
const box = () => screen.getByPlaceholderText('0.00') as HTMLInputElement;
const given = () => screen.getByRole('status').textContent;

describe('AmountInput', () => {
  afterEach(() => cleanup());

  it('shows commas while typing and two decimals after, and hands on the plain number', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.type(box(), '1400000');
    expect(box().value).toBe('1,400,000');
    expect(given()).toBe('1400000');
    await user.tab();
    expect(box().value).toBe('1,400,000.00');
    expect(given()).toBe('1400000.00');
    expect(Number(given())).toBe(1_400_000);
  });

  it('keeps the cursor on its digit when a comma moves', async () => {
    const user = userEvent.setup();
    render(<Page start="1234567" />);
    await user.click(box());
    box().setSelectionRange(1, 1); // after the 1 of 1,234,567
    await user.keyboard('9');
    expect(box().value).toBe('19,234,567');
    expect(box().selectionStart).toBe(2);
    await user.keyboard('{Backspace}{Backspace}');
    expect(box().value).toBe('234,567');
    expect(given()).toBe('234567');
  });

  it('Backspace and Delete get past a comma instead of stopping at it', async () => {
    const user = userEvent.setup();
    render(<Page start="1234567" />);
    await user.click(box());
    box().setSelectionRange(6, 6); // right behind the second comma of 1,234,567
    await user.keyboard('{Backspace}{Backspace}');
    expect(given()).toBe('123567');
    box().setSelectionRange(3, 3); // right before the comma of 123,567
    await user.keyboard('{Delete}{Delete}');
    expect(given()).toBe('12367');
  });

  it('takes cents, commas somebody types themselves, and an amount starting with a dot', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.type(box(), '1,432.80');
    expect(given()).toBe('1432.80');
    expect(box().value).toBe('1,432.80');
    await user.clear(box());
    await user.type(box(), '.5');
    await user.tab();
    expect(box().value).toBe('0.50');
  });

  it('ignores what is not an amount: letters, a minus, a second dot, a ninth decimal', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.type(box(), '-1a2.3.4');
    expect(given()).toBe('12.34');
    await user.clear(box());
    await user.type(box(), '0.123456789');
    expect(given()).toBe('0.12345678');
  });

  it('pastes 1,400,000.00 but not a number written another way, which would come out as another amount', async () => {
    const user = userEvent.setup();
    render(<Page />);
    await user.click(box());
    await user.paste('1,400,000.00');
    expect(given()).toBe('1400000.00');
    await user.clear(box());
    for (const text of ['1.400.000,00', '1,5', '12 points', '-5']) await user.paste(text);
    expect(given()).toBe('');
  });

  it('stays empty when it is left empty', () => {
    render(<Page />);
    fireEvent.blur(box());
    expect(box().value).toBe('');
  });
});
