import { sleep } from './browse.js';
import type { PageState, SiteAdapter } from './adapters/types.js';

export interface TrackerOptions {
  pollMs: number;
  /** Consecutive quiet polls (same length, not busy, text after user message) that count as "done". */
  quietPolls: number;
  timeoutMs: number;
}

export const defaultTracker: TrackerOptions = { pollMs: 3000, quietPolls: 3, timeoutMs: 10 * 60_000 };

export interface ReplyResult {
  text: string;
  timedOut: boolean;
  elapsedMs: number;
  /** The wait was cut short by the caller (e.g. an authorization request needs a human decision first). */
  interrupted?: boolean;
}

/**
 * Completion = text appeared after the user's message AND the page is not "generating" AND the transcript
 * length is unchanged for `quietPolls` consecutive polls. Deterministic; no model involved.
 */
export async function waitReply(adapter: SiteAdapter, userText: string, opts: TrackerOptions, onTick?: (s: PageState) => void | false): Promise<ReplyResult> {
  const t0 = Date.now();
  let quiet = 0;
  let lastLen = -1;
  let last = '';
  let sawUser = false;
  while (Date.now() - t0 < opts.timeoutMs) {
    await sleep(opts.pollMs);
    let s: PageState;
    try {
      s = await adapter.readState(userText);
    } catch {
      continue; // transient (navigation / reload)
    }
    if (onTick?.(s) === false) return { text: s.afterUser, timedOut: false, elapsedMs: Date.now() - t0, interrupted: true };
    if (!sawUser && s.sawUser) sawUser = true;
    if (s.afterUser) last = s.afterUser;
    const stable = s.len === lastLen;
    lastLen = s.len;
    if (sawUser && s.afterUser && !s.busy && stable) {
      quiet++;
      if (quiet >= opts.quietPolls) return { text: s.afterUser, timedOut: false, elapsedMs: Date.now() - t0 };
    } else {
      quiet = 0;
    }
  }
  return { text: last, timedOut: true, elapsedMs: Date.now() - t0 };
}
