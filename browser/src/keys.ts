/**
 * Write-key classes, shared by every JavaScript SDK in `sdks/` (the server SDK
 * bundles this file from source).
 *
 * Public write-key prefixes: `togo_pkl_` (live) and `togo_pkt_` (test), plus
 * the generic `pk_` spelling. Test and live behave identically in an SDK, with
 * one exception: a reserved `$` name in `track()` is sent under a test key, so
 * the server's refusal reaches `verify_tracking`, and dropped under a live one
 * (`reserved.ts`). Either way nothing is stored, so the class still never
 * changes what production keeps.
 */
export const WRITE_KEY_PREFIXES = ['togo_pkl_', 'togo_pkt_', 'pk_test_', 'pk_live_'] as const;

/**
 * The prefix the server reads as a test key — the edge's own, held equal by
 * the server's envelope contract test. The generic `pk_test_` is not one:
 * the edge treats every other prefix as live, and so does this.
 */
export const TEST_WRITE_KEY_PREFIX = 'togo_pkt_';

/** Whether the server sends this key's events to the test inspector. */
export function isTestWriteKey(key: string): boolean {
  return key.startsWith(TEST_WRITE_KEY_PREFIX);
}

/**
 * Secrets, never a write key and never in a browser bundle: every `togo_sk…`
 * key (read, admin, cli) — the `s` is there so this check can be one prefix —
 * and the generic `sk_`.
 */
export const SECRET_KEY_PREFIXES = ['togo_sk', 'sk_'] as const;

export type KeyClass = 'write' | 'secret' | 'unknown';

/** Which kind of string this is, judged from its prefix alone — no request. */
export function keyClass(key: unknown): KeyClass {
  if (typeof key !== 'string') return 'unknown';
  if (WRITE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'write';
  if (SECRET_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) return 'secret';
  return 'unknown';
}
