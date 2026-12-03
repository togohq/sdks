/**
 * The batching knobs, for this repository's own harnesses — never an option.
 *
 * **Batching is ours to set, not the customer's.** Every request costs us a
 * Worker invocation, three Queue operations and a key read whatever it
 * carries, so `batchSize: 1` is a per-event cost nobody chose on purpose, and
 * at volume it runs into the per-project rate limit and the queue starts
 * evicting. An event that must leave NOW has `flush()`, which costs one
 * request for that moment rather than one per event for the life of the page.
 *
 * The scenario runner and the e2e journeys still need an upload to happen
 * exactly when they release it, so the knobs live here, keyed by a registry
 * symbol rather than a named option: absent from `ClientOptions`, from the
 * docs and from every type a caller sees, and shared by both SDKs because
 * `Symbol.for` resolves to one symbol across the two bundles.
 *
 * Not a security boundary — anyone reading this source can pass it. What
 * bounds a client that sends one event per request is the edge's per-project
 * rate limit. This only keeps the setting out of the documented surface, where
 * an agent copying another vendor's `flushAt: 1` would find it.
 */
export const TUNING = Symbol.for('togo.tuning');

export interface Tuning {
  /** Events per request, at most `MAX_BATCH_SIZE` — not clamped, a harness passes a valid one. */
  batchSize?: number;
  /** How long the first queued event waits, ms. */
  flushIntervalMs?: number;
}
