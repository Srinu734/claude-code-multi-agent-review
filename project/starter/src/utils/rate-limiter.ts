
/**
 * Rate Limiter for API requests and token usage.
 *
 * Prevents exceeding Anthropic API rate limits.
 *
 * Features:
 * - Tracks requests and tokens in the last 60 seconds.
 * - Limits concurrent API requests.
 * - Estimates token usage.
 * - Uses a sliding window algorithm.
 */

export interface RateLimiterConfig {
  /** Maximum requests per minute */
  maxRequestsPerMinute: number;

  /** Maximum tokens per minute */
  maxTokensPerMinute: number;

  /** Maximum concurrent requests */
  maxConcurrent: number;
}

export const DEFAULT_RATE_LIMITS: RateLimiterConfig = {
  maxRequestsPerMinute: 50,
  maxTokensPerMinute: 100000,
  maxConcurrent: 5
};

interface RequestRecord {
  timestamp: number;
  tokens: number;
}

const WINDOW_MS = 60_000;
const BUFFER_MS = 100;
const MAX_WAIT_MS = 5000;

/**
 * Rate Limiter Class
 */
export class RateLimiter {
  private config: RateLimiterConfig;

  private requestHistory: RequestRecord[] = [];

  private activeRequests = 0;

  private activeRequestRecords: RequestRecord[] = [];

  private waitQueue: Array<() => void> = [];

  constructor(config: Partial<RateLimiterConfig> = {}) {
    this.config = {
      ...DEFAULT_RATE_LIMITS,
      ...config
    };

    if (
      !Number.isInteger(this.config.maxRequestsPerMinute) ||
      this.config.maxRequestsPerMinute <= 0 ||
      !Number.isInteger(this.config.maxTokensPerMinute) ||
      this.config.maxTokensPerMinute <= 0 ||
      !Number.isInteger(this.config.maxConcurrent) ||
      this.config.maxConcurrent <= 0
    ) {
      throw new Error(
        "Rate limiter configuration must contain positive integers."
      );
    }
  }

  /**
   * Acquire permission to make an API request.
   */
  async acquire(estimatedTokens: number = 1000): Promise<void> {
    if (
      !Number.isFinite(estimatedTokens) ||
      estimatedTokens < 0
    ) {
      throw new Error(
        "Estimated tokens must be a non-negative number."
      );
    }

    if (estimatedTokens > this.config.maxTokensPerMinute) {
      throw new Error(
        "Estimated tokens exceed the maximum tokens allowed per minute."
      );
    }

    while (true) {
      this.pruneOldRecords();

      // Check concurrent request limit.
      if (this.activeRequests >= this.config.maxConcurrent) {
        await this.waitForSlot();
        continue;
      }

      // Calculate current request usage.
      const requestsInWindow = this.requestHistory.length;

      const tokensInWindow = this.requestHistory.reduce(
        (sum, record) => sum + record.tokens,
        0
      );

      const requestLimitReached =
        requestsInWindow >= this.config.maxRequestsPerMinute;

      const tokenLimitReached =
        tokensInWindow + estimatedTokens >
        this.config.maxTokensPerMinute;

      // Wait if rate limits are reached.
      if (requestLimitReached || tokenLimitReached) {
        await this.waitForRateLimit(estimatedTokens);
        continue;
      }

      // Create request record.
      const requestRecord: RequestRecord = {
        timestamp: Date.now(),
        tokens: estimatedTokens
      };

      // Reserve the request slot.
      this.activeRequests++;

      this.activeRequestRecords.push(requestRecord);

      this.requestHistory.push(requestRecord);

      return;
    }
  }

  /**
   * Release a request slot after completion.
   */
  release(actualTokens?: number): void {
    if (
      actualTokens !== undefined &&
      (!Number.isFinite(actualTokens) || actualTokens < 0)
    ) {
      throw new Error(
        "Actual tokens must be a non-negative number."
      );
    }

    // Get the oldest active request.
    const requestRecord = this.activeRequestRecords.shift();

    // Do not release a slot that was never acquired.
    if (!requestRecord) {
      return;
    }

    // Update actual token usage if supplied.
    if (actualTokens !== undefined) {
      requestRecord.tokens = actualTokens;
    }

    this.activeRequests = Math.max(
      0,
      this.activeRequests - 1
    );

    // Wake the next waiting request.
    const next = this.waitQueue.shift();

    if (next) {
      next();
    }
  }

  /**
   * Get current rate limit status.
   */
  getStatus(): {
    activeRequests: number;
    requestsInWindow: number;
    tokensInWindow: number;
    availableRequests: number;
    availableTokens: number;
  } {
    this.pruneOldRecords();

    const requestsInWindow = this.requestHistory.length;

    const tokensInWindow = this.requestHistory.reduce(
      (sum, record) => sum + record.tokens,
      0
    );

    return {
      activeRequests: this.activeRequests,

      requestsInWindow,

      tokensInWindow,

      availableRequests: Math.max(
        0,
        this.config.maxRequestsPerMinute - requestsInWindow
      ),

      availableTokens: Math.max(
        0,
        this.config.maxTokensPerMinute - tokensInWindow
      )
    };
  }

  /**
   * Check whether a request can proceed immediately.
   */
  canProceed(estimatedTokens: number = 1000): boolean {
    this.pruneOldRecords();

    if (
      !Number.isFinite(estimatedTokens) ||
      estimatedTokens < 0 ||
      estimatedTokens > this.config.maxTokensPerMinute
    ) {
      return false;
    }

    const requestsInWindow = this.requestHistory.length;

    const tokensInWindow = this.requestHistory.reduce(
      (sum, record) => sum + record.tokens,
      0
    );

    return (
      this.activeRequests < this.config.maxConcurrent &&
      requestsInWindow < this.config.maxRequestsPerMinute &&
      tokensInWindow + estimatedTokens <=
        this.config.maxTokensPerMinute
    );
  }

  /**
   * Wait for an available concurrent request slot.
   */
  private async waitForSlot(): Promise<void> {
    if (this.activeRequests < this.config.maxConcurrent) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.waitQueue.push(resolve);
    });
  }

  /**
   * Wait until rate limits allow another request.
   */
  private async waitForRateLimit(
    estimatedTokens: number
  ): Promise<void> {
    while (true) {
      this.pruneOldRecords();

      const requestsInWindow = this.requestHistory.length;

      const tokensInWindow = this.requestHistory.reduce(
        (sum, record) => sum + record.tokens,
        0
      );

      const requestLimitReached =
        requestsInWindow >= this.config.maxRequestsPerMinute;

      const tokenLimitReached =
        tokensInWindow + estimatedTokens >
        this.config.maxTokensPerMinute;

      if (!requestLimitReached && !tokenLimitReached) {
        return;
      }

      // Safely get the oldest record.
      const oldestRecord = this.requestHistory[0];

      if (!oldestRecord) {
        return;
      }

      const oldestTimestamp = oldestRecord.timestamp;

      const expirationTime = oldestTimestamp + WINDOW_MS;

      const waitTime = Math.max(
        BUFFER_MS,
        expirationTime - Date.now() + BUFFER_MS
      );

      // Wait before checking limits again.
      await new Promise<void>((resolve) => {
        setTimeout(
          resolve,
          Math.min(waitTime, MAX_WAIT_MS)
        );
      });
    }
  }

  /**
   * Remove request records older than 60 seconds.
   */
  private pruneOldRecords(): void {
    const cutoffTimestamp = Date.now() - WINDOW_MS;

    this.requestHistory = this.requestHistory.filter(
      (record) => record.timestamp > cutoffTimestamp
    );
  }
}

/**
 * Wrap an asynchronous function with rate limiting.
 */
export async function withRateLimit<T>(
  rateLimiter: RateLimiter,
  fn: () => Promise<T>,
  estimatedTokens: number = 1000
): Promise<T> {
  await rateLimiter.acquire(estimatedTokens);

  try {
    const result = await fn();

    return result;
  } finally {
    rateLimiter.release();
  }
}

/**
 * Global rate limiter instance.
 */
export const globalRateLimiter = new RateLimiter();
