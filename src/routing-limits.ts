/**
 * Bounds on telling a person (see docs/protocol.md, "Telling a person").
 * A plain constant with no imports, so the browser can use it without zod.
 */
export const ROUTING_LIMITS = {
  /** Queued tells one person can have waiting. */
  queuedPerRecipient: 100,
  /** Queued tells from one person to another. */
  queuedPerPair: 5,
  /** Days a queued tell waits before it expires. */
  queuedDays: 7,
  /** Days a finished tell's status is kept for its sender. */
  keptDays: 30,
  /** Direct messages the matcher sees per tell. */
  history: 20,
  /** Characters of each history message the matcher sees. */
  historyChars: 500,
} as const;
