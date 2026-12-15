// The shared failure budget is charged after verification. Bound work already
// in progress separately, without queuing passwords or inspecting identities.
export class LoginVerification {
  private readonly limit: number;
  private active = 0;
  private exhaustedActive = false;

  constructor(limit = 2) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 4) {
      throw new RangeError('loginVerificationConcurrency must be an integer from 1 to 4');
    }
    this.limit = limit;
  }

  // Undefined means no work was admitted, distinct from a failed comparison.
  async tryRun(exhausted: boolean, check: () => Promise<boolean>): Promise<boolean | undefined> {
    if (this.active >= this.limit || (exhausted && this.exhaustedActive)) return undefined;
    this.active++;
    if (exhausted) this.exhaustedActive = true;
    try {
      return await check();
    } finally {
      this.active--;
      if (exhausted) this.exhaustedActive = false;
    }
  }
}
