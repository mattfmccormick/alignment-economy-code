import { Router, Response } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { getAccount } from '../../core/account.js';
import { authMiddleware, requireSelf } from '../middleware/auth.js';
import { validateBody } from '../middleware/validate.js';
import * as schemas from '../schemas.js';

/** Longest contact name, in characters. */
const NAME_MAX = 40;

const ACCOUNT_ID = /^[0-9a-f]{40}$/;

export function contactRoutes(db: DatabaseSync) {
  const router = Router();

  // Every refusal has the same shape as the rest of the API, so the apps can
  // show the message as it is.
  function fail(res: Response, status: number, code: string, message: string, extra: object = {}): void {
    res.status(status).json({ success: false, error: { code, message, ...extra } });
  }

  // Verify the authenticated caller owns the contact row referenced by :id.
  // Used by every PUT/DELETE on a contact. Returns true and writes nothing
  // if the check passes; otherwise responds with the appropriate error and
  // returns false (caller should bail immediately).
  function ownsContact(contactId: string, callerAccountId: string, res: Response): boolean {
    const row = db
      .prepare('SELECT owner_id FROM contacts WHERE id = ?')
      .get(contactId) as { owner_id?: string } | undefined;
    if (!row) {
      fail(res, 404, 'CONTACT_NOT_FOUND', 'That contact is not in your list any more');
      return false;
    }
    if (row.owner_id !== callerAccountId) {
      fail(res, 403, 'NOT_CONTACT_OWNER', 'Only the contact owner can modify this row');
      return false;
    }
    return true;
  }

  // A name is what you call someone, like a phone contact: required, up to
  // NAME_MAX characters, no control characters. Returns the cleaned name, or
  // null after answering with the problem.
  function cleanName(raw: unknown, res: Response): string | null {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!name) {
      fail(res, 400, 'NAME_REQUIRED', 'Give the contact a name');
      return null;
    }
    if ([...name].length > NAME_MAX) {
      fail(res, 400, 'NAME_TOO_LONG', `Keep the name to ${NAME_MAX} characters or fewer`);
      return null;
    }
    // Control characters on purpose: a name holding one could not be shown.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      fail(res, 400, 'NAME_INVALID', 'The name has a character that cannot be shown');
      return null;
    }
    return name;
  }

  // GET /contacts/:ownerId - list contacts for an account. Owner only, signed
  // GET (X-AE-* headers). An address book says who someone deals with and
  // what they call them; it used to be readable by anyone who knew the id.
  router.get('/:ownerId', authMiddleware(db), requireSelf('ownerId'), (req, res) => {
    const contacts = db.prepare(
      `SELECT c.*, a.public_key, a.percent_human, a.type as account_type
       FROM contacts c
       JOIN accounts a ON a.id = c.contact_account_id
       WHERE c.owner_id = ?
       ORDER BY c.is_favorite DESC, c.nickname ASC`
    ).all(req.accountId!) as Array<Record<string, unknown>>;
    res.json({ contacts });
  });

  // POST /contacts - add a contact. Auth-required: the signed account is
  // the owner. Body ownerId is back-compat (rejected with 403 if mismatched).
  // Like a phone: someone gives you their account number and you save it
  // under a name you choose. The account must exist on the chain.
  router.post('/', authMiddleware(db), validateBody(schemas.createContact), (req, res) => {
    const ownerId = req.accountId!;
    const { contactAccountId, nickname } = req.body.payload || req.body;
    const claimedOwnerId = (req.body.payload && req.body.payload.ownerId) ?? req.body.ownerId;
    if (claimedOwnerId && claimedOwnerId !== ownerId) {
      return fail(res, 403, 'OWNER_MISMATCH', 'ownerId does not match the authenticated account');
    }
    const accountId = typeof contactAccountId === 'string' ? contactAccountId.trim().toLowerCase() : '';
    if (!ACCOUNT_ID.test(accountId)) {
      return fail(res, 400, 'INVALID_ACCOUNT_ID', 'An account number is 40 characters, only 0-9 and a-f');
    }
    if (accountId === ownerId) {
      return fail(res, 400, 'OWN_ACCOUNT', 'That is your own account');
    }
    const name = cleanName(nickname, res);
    if (name === null) return;

    if (!getAccount(db, accountId)) {
      return fail(res, 404, 'ACCOUNT_NOT_FOUND', 'No account with that number on this network. Check it was copied in full.');
    }
    const existing = db
      .prepare('SELECT id, nickname FROM contacts WHERE owner_id = ? AND contact_account_id = ?')
      .get(ownerId, accountId) as { id: string; nickname: string } | undefined;
    if (existing) {
      return fail(res, 409, 'CONTACT_EXISTS', `Already in your contacts as ${existing.nickname || 'a contact with no name'}`, {
        contactId: existing.id,
        nickname: existing.nickname,
      });
    }

    const id = uuid();
    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      `INSERT INTO contacts (id, owner_id, contact_account_id, nickname, is_favorite, created_at)
       VALUES (?, ?, ?, ?, 0, ?)`
    ).run(id, ownerId, accountId, name, now);
    res.json({ id, ownerId, contactAccountId: accountId, nickname: name });
  });

  // PUT /contacts/:id/favorite - toggle favorite. Auth + ownership-checked.
  router.put('/:id/favorite', authMiddleware(db), (req, res) => {
    const id = req.params.id as string;
    if (!ownsContact(id, req.accountId!, res)) return;
    const { isFavorite } = req.body.payload || req.body;
    db.prepare('UPDATE contacts SET is_favorite = ? WHERE id = ?').run(isFavorite ? 1 : 0, id);
    res.json({ success: true });
  });

  // PUT /contacts/:id - update nickname. Auth + ownership-checked.
  router.put('/:id', authMiddleware(db), (req, res) => {
    const id = req.params.id as string;
    if (!ownsContact(id, req.accountId!, res)) return;
    const { nickname } = req.body.payload || req.body;
    const name = cleanName(nickname, res);
    if (name === null) return;
    db.prepare('UPDATE contacts SET nickname = ? WHERE id = ?').run(name, id);
    res.json({ success: true });
  });

  // DELETE /contacts/:id - Auth + ownership-checked.
  router.delete('/:id', authMiddleware(db), (req, res) => {
    const id = req.params.id as string;
    if (!ownsContact(id, req.accountId!, res)) return;
    db.prepare('DELETE FROM contacts WHERE id = ?').run(id);
    res.json({ success: true });
  });

  // GET /contacts/search?q=... - search accounts by ID prefix
  router.get('/search/accounts', (req, res) => {
    const q = (req.query.q as string) || '';
    if (q.length < 3) return res.json({ accounts: [] });

    const accounts = db.prepare(
      // No earned_balance here (audit #27): this endpoint is unauthenticated and
      // enumerable by a 3-char id prefix, so returning balances handed anyone a
      // way to read them across the network. The picker needs only id, type,
      // percent_human.
      `SELECT id, public_key, type, percent_human, is_active
       FROM accounts WHERE id LIKE ? AND is_active = 1 LIMIT 10`
    ).all(`${q}%`) as Array<Record<string, unknown>>;

    res.json({ accounts });
  });

  return router;
}
