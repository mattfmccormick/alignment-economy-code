import { DatabaseSync } from 'node:sqlite';
import { v4 as uuid } from 'uuid';
import { ValidationError } from '../core/errors.js';
import { MAX_SPACE_HIERARCHY_ANCESTORS } from '../core/constants.js';
import type { Space, SpaceType } from './types.js';

function rowToSpace(row: Record<string, unknown>): Space {
  return {
    id: row.id as string,
    name: row.name as string,
    type: row.type as SpaceType,
    parentId: row.parent_id as string | null,
    entityId: row.entity_id as string | null,
    collectionRate: row.collection_rate as number,
    isActive: (row.is_active as number) === 1,
    createdAt: row.created_at as number,
  };
}

export function registerSpace(
  db: DatabaseSync,
  name: string,
  type: SpaceType,
  parentId?: string,
  entityId?: string,
  collectionRate: number = 0,
  // Chain-ordering (audit #16): deterministic id + block timestamp on the
  // space_register apply path; random uuid + wall clock on the seed/legacy path.
  opts?: { id?: string; now?: number },
): Space {
  const id = opts?.id ?? uuid();
  const now = opts?.now ?? Math.floor(Date.now() / 1000);

  if (collectionRate < 0 || collectionRate > 100) {
    throw new ValidationError('Collection rate must be 0-100', 'INVALID_COLLECTION_RATE');
  }

  db.prepare(
    `INSERT INTO spaces (id, name, type, parent_id, entity_id, collection_rate, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
  ).run(id, name, type, parentId ?? null, entityId ?? null, collectionRate, now);

  return getSpace(db, id)!;
}

export function getSpace(db: DatabaseSync, spaceId: string): Space | null {
  const row = db.prepare('SELECT * FROM spaces WHERE id = ?').get(spaceId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return rowToSpace(row);
}

/**
 * The spaces above `spaceId`, nearest first (building, then city, then state).
 *
 * Bounded two ways so the walk always ends, since it runs inside the day
 * boundary on every node:
 *   - at most `maxAncestors` levels (MAX_SPACE_HIERARCHY_ANCESTORS by default);
 *   - it stops if it would revisit a space, so a loop in the table cannot trap
 *     it. Signed ops cannot build a loop (a space id is derived from its own
 *     signature, so a parent can never name a child that does not exist yet),
 *     but this function must not depend on that.
 * A missing parent also ends the walk.
 */
export function getSpaceAncestors(
  db: DatabaseSync,
  spaceId: string,
  maxAncestors: number = MAX_SPACE_HIERARCHY_ANCESTORS,
): Space[] {
  const ancestors: Space[] = [];
  const seen = new Set<string>([spaceId]);
  let current = getSpace(db, spaceId);
  while (current && current.parentId && ancestors.length < maxAncestors) {
    if (seen.has(current.parentId)) break;
    const parent = getSpace(db, current.parentId);
    if (!parent) break;
    seen.add(parent.id);
    ancestors.push(parent);
    current = parent;
  }
  return ancestors;
}
