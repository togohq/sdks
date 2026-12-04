import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { redactEmails } from './page.js';
import { isHoldableName } from './reserved.js';

/** The shared cases every SDK's email check answers alike. */
const { emails, notEmails } = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../scenarios/fixtures/email-cases.json'),
    'utf8',
  ),
) as { emails: string[]; notEmails: string[] };

describe('the shared email cases', () => {
  it.each(emails)('%s holds an address', (text) => {
    expect(isHoldableName(text)).toBe(false);
    expect(redactEmails(text)).toContain('REDACTED_EMAIL');
  });

  it.each(notEmails)('%s holds none', (text) => {
    expect(isHoldableName(text)).toBe(true);
    expect(redactEmails(text)).toBe(text);
  });
});
