/** Jev reads this much of a text; its answers were measured on it. */
export const JEV_TEXT_CHARS = 3_000;
export const JUDGE_STEP = { retries: { limit: 2, delay: '5 seconds', backoff: 'exponential' }, timeout: '60 seconds' } as const;
