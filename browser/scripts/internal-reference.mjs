/**
 * What may never ship in a published tarball: a reference into the closed
 * repository — a design doc, a decision record, the repository's agent
 * instructions file, an internal package or path.
 *
 * One definition, used by every package's `check-pack.mjs` (on every file of
 * the packed tarball) and by the release script that drafts a CHANGELOG section
 * (before it writes one). It lives inside `sdks/` because the SDKs must not
 * import from the rest of the repository; the release, outside, may import it.
 *
 * A directory path counts wherever it starts a path segment, bare or relative
 * (`<dir>/x`, `../../<dir>/x`), except inside a URL: right after a host
 * (`nuget.org/packages/TogoHq.Sdk`) or anywhere after `https://`.
 */
export const INTERNAL_REFERENCE =
  /\b(?:prd|fr|adr)-[a-z0-9-]+\.md\b|\bADR-\d{4}\b|\bCLAUDE\.md\b|@togohq\/(?!sdk-|cli\b)[a-z-]+|(?<![\w-])(?<!\.[a-z]{2,6}\/)(?<!https?:\/\/\S*)(?:apps|packages|workers)\/[a-z]/i;

/**
 * A match that is a package's own product vocabulary, not a reference to us —
 * keyed by npm name, so the package's `check-pack.mjs` and the release drafting
 * its CHANGELOG read the same exception. The CLI's `togo init` writes a managed
 * block into the CUSTOMER's Claude Code instructions file or `AGENTS.md`, so its
 * bundle has to name that file and its README has to tell the user. The cost,
 * accepted: a line in the CLI's tarball citing OUR instructions file passes too. Every other
 * pattern still applies to the CLI, on the same line.
 *
 * @type {Record<string, readonly string[]>}
 */
// Built from parts so this file does not trip the matcher it defines.
export const OWN_VOCABULARY = { '@togohq/cli': ['CLAUDE' + '.md'] };

/**
 * Every line of `text` that references the closed repository, 1-based — its
 * first match that is not in `OWN_VOCABULARY[packageName]`.
 *
 * @param {string} text
 * @param {{ packageName?: string }} [options]
 * @returns {{ line: number, match: string }[]}
 */
export function internalReferences(text, { packageName } = {}) {
  const own = new Set(OWN_VOCABULARY[packageName] ?? []);
  const every = new RegExp(INTERNAL_REFERENCE.source, `${INTERNAL_REFERENCE.flags}g`);
  const hits = [];
  text.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(every)) {
      if (own.has(match[0])) continue;
      hits.push({ line: index + 1, match: match[0] });
      break;
    }
  });
  return hits;
}
