// FR-07 / NFR-06: uploads are parsed one at a time per bank and at most `limit` at once in this
// process, so a burst of large files cannot take the memory or CPU of every bank. A request over
// the limit is answered 503 with Retry-After at once (no queue to grow). Per process: each app
// instance protects its own memory. O(1) per call.

export const IMPORT_PARALLEL = 2;
export const IMPORT_RETRY_AFTER_S = 5;

export class UploadGate {
  private readonly banks = new Set<string>();
  private readonly limit: number;

  constructor(limit = IMPORT_PARALLEL) {
    this.limit = limit;
  }

  /** Takes a slot for `bank`; false when the bank already parses or all slots are taken. */
  enter(bank: string): boolean {
    if (this.banks.has(bank) || this.banks.size >= this.limit) return false;
    this.banks.add(bank);
    return true;
  }

  leave(bank: string): void {
    this.banks.delete(bank);
  }

  get active(): number {
    return this.banks.size;
  }
}
