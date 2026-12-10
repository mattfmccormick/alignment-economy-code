// The digest the state root holds for a court post (court_arguments.content_hash).
// A leaf module: the schema migration fills the column for old rows with it.

import { createHash } from 'node:crypto';

/**
 * One digest of a post's text, files and offers, in their stored forms
 * (court/case-apply.ts insertArgument). The state root hashes this instead of
 * the long text, so a block re-hashes 64 characters per post, not 5,000.
 */
export function courtArgumentContentHash(text: string, attachmentsJson: string | null, offersJson: string | null): string {
  return createHash('sha256')
    .update(`ae.court.argument.v1|${JSON.stringify([text, attachmentsJson ?? '', offersJson ?? ''])}`, 'utf8')
    .digest('hex');
}
