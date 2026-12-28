const MINUTE = 60 * 1000;

/**
 * Tells how long there have been unsaved changes: `show` gets the minutes, and from 20 minutes on `remind` is called
 * every 5 minutes (Potlatch 3 potlatch2.mxml saveTimeWrite).
 */
export class SaveReminder {
  private timer: ReturnType<typeof setInterval> | null = null;
  private since = 0;
  private reminded = 0;
  private show: (minutes: number) => void;
  private remind: (minutes: number) => void;

  /** Create a reminder that is not running. */
  constructor(show: (minutes: number) => void, remind: (minutes: number) => void) {
    this.show = show;
    this.remind = remind;
  }

  /** Start counting when there are unsaved changes, and stop when there are none. */
  update(unsaved: boolean): void {
    if (unsaved === (this.timer !== null)) return;
    if (unsaved) {
      this.since = Date.now();
      this.reminded = 0;
      this.timer = setInterval(() => this.tick(), MINUTE);
    } else {
      clearInterval(this.timer!);
      this.timer = null;
      this.show(0);
    }
  }

  /** Count by the clock, since browsers slow down the timers of hidden tabs. */
  private tick(): void {
    const minutes = Math.round((Date.now() - this.since) / MINUTE);
    this.show(minutes);
    const fives = Math.floor(minutes / 5);
    if (minutes < 20 || fives === this.reminded) return;
    this.reminded = fives;
    this.remind(minutes);
  }
}
