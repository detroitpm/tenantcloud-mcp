/** Tuning for how hard the client may press the API. */
export interface RateLimitOptions {
  /** Most requests in flight at once. */
  maxConcurrent?: number;
  /** Waits before each retry of a rate-limited GET, when the server names none. */
  retryDelaysMs?: number[];
  /** Longest server-requested wait to sit through; a longer one fails at once. */
  maxWaitMs?: number;
}

const DEFAULTS = {
  maxConcurrent: 3,
  retryDelaysMs: [2_000, 6_000, 15_000],
  maxWaitMs: 30_000,
};

/**
 * Keeps one client's traffic polite: caps parallel requests, and after a 429
 * holds back every request (not only the refused one) until the wait is over.
 *
 * Only GETs are retried. A write that got a 429 is reported to the caller, so
 * a charge, payment or message can never be sent twice from here.
 */
export class RateLimiter {
  private readonly options: Required<RateLimitOptions>;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private pausedUntil = 0;

  constructor(options: RateLimitOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  async run(
    method: string,
    send: () => Promise<Response>,
    signal?: AbortSignal,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.sendWhenClear(send, signal);
      if (response.status !== 429) {
        return response;
      }

      const wait =
        retryAfterMs(response.headers.get("retry-after")) ?? this.options.retryDelaysMs[attempt];
      if (wait !== undefined && wait <= this.options.maxWaitMs) {
        this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
        if (method === "GET" && attempt < this.options.retryDelaysMs.length) {
          await response.body?.cancel();
          continue;
        }
      }
      return response;
    }
  }

  private async sendWhenClear(
    send: () => Promise<Response>,
    signal?: AbortSignal,
  ): Promise<Response> {
    await this.acquire();
    try {
      // Re-check after each wait: another request may have extended the pause.
      for (let left = this.pausedUntil - Date.now(); left > 0; left = this.pausedUntil - Date.now()) {
        await sleep(left, signal);
      }
      signal?.throwIfAborted();
      return await send();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.options.maxConcurrent) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      next(); // hands its slot straight over, so `active` stays the same
    } else {
      this.active--;
    }
  }
}

/** Parse a Retry-After header (seconds or an HTTP date) into milliseconds. */
export function retryAfterMs(value: string | null): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const seconds = Number(value);
  const ms = Number.isNaN(seconds) ? Date.parse(value) - Date.now() : seconds * 1000;
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
