// A nested proof may have multiple active layers. Parents must release their
// slot before waiting for a tool, a child report or an approval.
export class InferenceSlots {
  private available = 16;
  private waiting = new Set<() => void>();

  async acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.available > 0) this.available--;
    else
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(grant);
          reject(signal.reason);
        };
        const grant = () => {
          this.waiting.delete(grant);
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        this.waiting.add(grant);
        signal.addEventListener("abort", cancel, { once: true });
      });
    return () => {
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.available++;
    };
  }
}
