import type { ErrorCode } from './contract.js';

/** An error answered with the contract's `Error` body. */
export class ApiError extends Error {
  constructor(public status: number, public code: ErrorCode, message: string, public details?: Record<string, string>, public headers?: Record<string, string>) {
    super(message);
  }
}
