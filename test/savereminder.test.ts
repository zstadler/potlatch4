import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SaveReminder } from '../src/ui/savereminder';

const MINUTE = 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('The save reminder (Potlatch 3 potlatch2.mxml saveTimeWrite)', () => {
  /** A reminder and what it showed and reminded of. */
  function setup() {
    const shown: number[] = [];
    const reminded: number[] = [];
    return { shown, reminded, reminder: new SaveReminder(m => shown.push(m), m => reminded.push(m)) };
  }

  it('counts the minutes since the first unsaved change and reminds every 5 minutes from 20 on', () => {
    const { shown, reminded, reminder } = setup();
    reminder.update(true);
    vi.advanceTimersByTime(3 * MINUTE);
    reminder.update(true);
    vi.advanceTimersByTime(28 * MINUTE);
    expect([shown.length, shown.at(-1), reminded]).toEqual([31, 31, [20, 25, 30]]);
  });

  it('starts again after a save', () => {
    const { shown, reminded, reminder } = setup();
    reminder.update(false);
    reminder.update(true);
    vi.advanceTimersByTime(21 * MINUTE);
    reminder.update(false);
    vi.advanceTimersByTime(30 * MINUTE);
    expect([shown.at(-1), shown.length]).toEqual([0, 22]);
    reminder.update(true);
    vi.advanceTimersByTime(20 * MINUTE);
    expect([shown.at(-1), reminded]).toEqual([20, [20, 20]]);
  });

  it('reminds once, late, when the browser held back its timer', () => {
    const { shown, reminded, reminder } = setup();
    reminder.update(true);
    vi.setSystemTime(Date.now() + 22 * MINUTE);
    vi.advanceTimersByTime(2 * MINUTE);
    expect([shown, reminded]).toEqual([[23, 24], [23]]);
  });
});
