/**
 * What Core watches for new entries, kept here once: web-tanstack imports this file for the `monitors` columns' types,
 * and `scripts/check-sql-schema.mjs` fails when the CHECK constraints accept anything else.
 */

/** A feed (RSS, Atom or JSON Feed) by its URL, or a YouTube channel or an X account by its `entity_identities` account. */
export const MONITOR_KINDS = ['feed', 'youtube', 'twitter'] as const;
export type MonitorKind = (typeof MONITOR_KINDS)[number];
/** Kinds whose check lists an entry once: a search window that only moves forward, where a feed lists its entries on every check. */
export const LIST_ONCE_MONITOR_KINDS: readonly MonitorKind[] = ['twitter'];

/**
 * A monitor's entry whose quality scores below this is not kept, and the public feed does not list what scored below it
 * and came in another way. On the labeled set (`scripts/quality-gold.json`) no entry a reader would save scored below
 * 0.31, while about half of those a reader would skip did.
 */
export const QUALITY_MIN = 0.3;

/** A paused monitor is one someone stopped; a failing one stays active and backs off on its own. */
export const MONITOR_STATUSES = ['active', 'paused'] as const;
export type MonitorStatus = (typeof MONITOR_STATUSES)[number];
