/** Deterministic coordinator time for deadline tests; never waits on wall time. */
export class ManualClock {
  constructor(private time = 0) {
    if (!Number.isSafeInteger(time) || time < 0) throw new RangeError("invalid initial time");
  }

  now = (): number => this.time;

  advance(ms: number): number {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(this.time + ms)) {
      throw new RangeError("invalid clock advance");
    }
    this.time += ms;
    return this.time;
  }
}

/** Await reached before changing competing state, then release the held operation. */
export function barrier(): { reached: Promise<void>; gate(): Promise<void>; release(): void } {
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return {
    reached,
    gate() { markReached(); return released; },
    release,
  };
}
