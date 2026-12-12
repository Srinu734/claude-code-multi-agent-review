
/**
 * Custom error class for review operations
 */
export class ReviewError extends Error {
  constructor(
    message: string,
    public code: string,
    public metadata?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ReviewError';

    // Preserve prototype chain
    Object.setPrototypeOf(this, ReviewError.prototype);

    // Capture stack trace in Node.js
    Error.captureStackTrace?.(this, ReviewError);
  }
}

/**
 * Error codes for the review system
 */
export const ErrorCodes = {
  // Configuration errors
  MISSING_API_KEY: 'MISSING_API_KEY',
  MISSING_GITHUB_TOKEN: 'MISSING_GITHUB_TOKEN',
  INVALID_CONFIG: 'INVALID_CONFIG',

  // GitHub errors
  PR_NOT_FOUND: 'PR_NOT_FOUND',
  FILE_NOT_FOUND: 'FILE_NOT_FOUND',
  GITHUB_API_ERROR: 'GITHUB_API_ERROR',
  RATE_LIMITED: 'RATE_LIMITED',

  // Agent errors
  AGENT_TIMEOUT: 'AGENT_TIMEOUT',
  AGENT_FAILED: 'AGENT_FAILED',
  STRUCTURED_OUTPUT_FAILED: 'STRUCTURED_OUTPUT_FAILED',

  // General errors
  RETRY_EXHAUSTED: 'RETRY_EXHAUSTED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR'
} as const;

export type ErrorCode =
  typeof ErrorCodes[keyof typeof ErrorCodes];

/**
 * Retry utility with exponential backoff and jitter
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  delayMs: number = 1000
): Promise<T> {

  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('maxRetries must be a non-negative integer');
  }

  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError('delayMs must be a non-negative number');
  }

  let lastError: unknown;

  // Initial attempt + maximum retries
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const result = await fn();

      return result;

    } catch (error) {

      lastError = error;

      // Stop when all retries are exhausted
      if (attempt > maxRetries) {
        break;
      }

      // Exponential backoff
      const backoffDelay =
        delayMs * Math.pow(2, attempt - 1);

      // Random jitter between 0 and 100 milliseconds
      const jitter = Math.floor(Math.random() * 101);

      const totalDelay = backoffDelay + jitter;

      console.warn(
        `Attempt ${attempt} failed. Retrying in ${totalDelay}ms...`
      );

      // Wait before retrying
      await new Promise<void>(resolve => {
        setTimeout(resolve, totalDelay);
      });
    }
  }

  throw new ReviewError(
    `Operation failed after ${maxRetries + 1} attempts`,
    ErrorCodes.RETRY_EXHAUSTED,
    {
      maxRetries,
      delayMs,
      originalError:
        lastError instanceof Error
          ? lastError.message
          : String(lastError)
    }
  );
}

/**
 * Wrap an async function with timeout
 */
export async function withTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  errorMessage: string = 'Operation timed out'
): Promise<T> {

  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('timeoutMs must be a non-negative number');
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  try {

    const operationPromise = Promise.resolve().then(() => fn());

    const timeoutPromise = new Promise<never>(
      (_, reject) => {

        timeoutId = setTimeout(() => {
          reject(
            new ReviewError(
              errorMessage,
              ErrorCodes.AGENT_TIMEOUT,
              {
                timeoutMs
              }
            )
          );
        }, timeoutMs);

      }
    );

    // Whichever completes first wins
    return await Promise.race([
      operationPromise,
      timeoutPromise
    ]);

  } finally {

    // Clear timer to prevent unnecessary execution
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }

  }
}

/**
 * Check if an error is a ReviewError
 */
export function isReviewError(
  error: unknown
): error is ReviewError {

  return error instanceof ReviewError;
}

/**
 * Format error for logging/display
 */
export function formatError(error: unknown): string {

  if (isReviewError(error)) {
    return `[${error.code}] ${error.message}`;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}
