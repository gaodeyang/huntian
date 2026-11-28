/**
 * A FIFO counting semaphore. The fleet needs one to cap how many machines
 * are dialed (or commanded) at the same time, so a rollout of 50 hosts does
 * not open 50 SSH connections in the same tick.
 */
export class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.available = Math.max(1, Math.floor(permits));
  }

  /** Waits for a permit and returns the release callback. */
  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
      return this.release.bind(this);
    }
    await new Promise<void>(resolve => this.waiters.push(resolve));
    return this.release.bind(this);
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.available += 1;
  }
}

/**
 * Runs `worker` over `items` with at most `limit` in flight, preserving the
 * input order of the results. The first rejection aborts the remaining work
 * — the callers here record per-item failures themselves instead.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const semaphore = new Semaphore(limit);
  await Promise.all(items.map(async (item, index) => {
    const release = await semaphore.acquire();
    try {
      results[index] = await worker(item, index);
    } finally {
      release();
    }
  }));
  return results;
}
