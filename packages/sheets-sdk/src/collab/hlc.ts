// Copied from the Formstr Sheets app (src/lib/collab/hlc.ts); keep the two the same.
// Stamps: a hybrid logical clock (see docs/collaboration.md, "Stamps").
//
// A stamp is "<ms, base36, 9 chars>.<counter, base36, 3 chars>.<device tag>". Fixed widths make string order
// equal time order, so stamps compare with < and >. A clock follows wall-clock time but never goes backwards
// and always moves past every stamp it has seen (`observe`), so an edit made after reading someone else's edit
// gets a later stamp even when the two devices' clocks disagree.

export type Stamp = string;

const MS_WIDTH = 9; // base36 milliseconds: 9 characters last until the year 5188
const COUNTER_WIDTH = 3; // 46,656 stamps per millisecond before borrowing from the next one

/** The smallest stamp: anything stamped wins over something without a stamp. */
export const NO_STAMP: Stamp = "";

export function compareStamps(a: Stamp | undefined, b: Stamp | undefined): number {
  const x = a ?? NO_STAMP;
  const y = b ?? NO_STAMP;
  return x < y ? -1 : x > y ? 1 : 0;
}

export function newerStamp(a: Stamp | undefined, b: Stamp | undefined): Stamp | undefined {
  return compareStamps(a, b) >= 0 ? a : b;
}

function parse(stamp: Stamp): { ms: number; counter: number } | null {
  const [ms, counter] = stamp.split(".");
  if (!ms || counter === undefined) return null;
  const msValue = parseInt(ms, 36);
  const counterValue = parseInt(counter, 36);
  return Number.isFinite(msValue) && Number.isFinite(counterValue) ? { ms: msValue, counter: counterValue } : null;
}

function format(ms: number, counter: number, tag: string): Stamp {
  return `${ms.toString(36).padStart(MS_WIDTH, "0")}.${counter.toString(36).padStart(COUNTER_WIDTH, "0")}.${tag}`;
}

export class HybridClock {
  private ms = 0;
  private counter = 0;

  constructor(
    /** Ends every stamp this clock makes, so two devices never make the same one. */
    readonly tag: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** A stamp later than every stamp made or observed so far. */
  next(): Stamp {
    const wall = this.now();
    if (wall > this.ms) {
      this.ms = wall;
      this.counter = 0;
    } else {
      this.counter += 1;
      if (this.counter >= 36 ** COUNTER_WIDTH) {
        this.ms += 1;
        this.counter = 0;
      }
    }
    return format(this.ms, this.counter, this.tag);
  }

  /** Moves the clock past a stamp seen in someone else's change. */
  observe(stamp: Stamp | undefined): void {
    if (!stamp) return;
    const seen = parse(stamp);
    if (!seen) return;
    if (seen.ms > this.ms || (seen.ms === this.ms && seen.counter > this.counter)) {
      this.ms = seen.ms;
      this.counter = seen.counter;
    }
  }
}
