// Keep trying a load until it works: backoff from 1 s up to 30 s, and at once
// when the device comes back online. Requests the server answers with a
// plain "no" (404 and other 4xx except 408/429) are not retried.
import { HttpError } from './api';

function permanent(e: unknown): boolean {
  return e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); window.removeEventListener('online', done); resolve(); };
    const t = window.setTimeout(done, ms);
    window.addEventListener('online', done);
  });
}

/**
 * Run `fn` until it succeeds. Returns undefined when `stillWanted` turns
 * false while waiting, or when the failure is permanent (then `onGiveUp`).
 */
export async function keepTrying<T>(
  fn: () => Promise<T>,
  opts: { label: string; stillWanted?: () => boolean; onGiveUp?: (e: unknown) => void; onFail?: (e: unknown, attempt: number) => void } = { label: 'load' },
): Promise<T | undefined> {
  for (let attempt = 0; ; attempt++) {
    if (opts.stillWanted && !opts.stillWanted()) return undefined;
    try {
      return await fn();
    } catch (e) {
      if (permanent(e)) { opts.onGiveUp?.(e); return undefined; }
      console.warn(opts.label, e);
      opts.onFail?.(e, attempt);
      const base = Math.min(30_000, 1000 * 2 ** attempt);
      await wait(base / 2 + Math.random() * (base / 2));
    }
  }
}
