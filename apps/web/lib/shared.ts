// One read of the chain shared between requests, in this server instance.

interface Slot {
  at: number;
  has?: boolean;
  value?: unknown;
  pending?: Promise<unknown>;
}

/**
 * Keeps answers for `ttlMs` and at most `max` of them, dropping the one not
 * used for longest. Requests that arrive during a read wait for it. If a
 * later read fails, the last good answer is served instead.
 */
export class Shared {
  private readonly slots = new Map<string, Slot>();

  private readonly ttlMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(ttlMs: number, max = Infinity, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
  }

  async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const slot: Slot = this.slots.get(key) ?? { at: 0 };
    // Put it last: the first one is then the least recently used.
    this.slots.delete(key);
    this.slots.set(key, slot);
    if (this.slots.size > this.max) this.slots.delete(this.slots.keys().next().value!);
    if (slot.has && this.now() - slot.at < this.ttlMs) return slot.value as T;
    slot.pending ??= load()
      .then((value) => {
        Object.assign(slot, { value, has: true, at: this.now() });
        return value;
      })
      .finally(() => (slot.pending = undefined));
    try {
      return (await slot.pending) as T;
    } catch (e) {
      if (slot.has) return slot.value as T;
      throw e;
    }
  }
}
