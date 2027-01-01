// Times for the add chain. Every one is a block timestamp, or a setting in
// days turned into seconds the same way on every node.

import type { DatabaseSync } from 'node:sqlite';
import { getNumberParam } from '../config/params.js';

export const DAY_SEC = 86_400;

/** A setting in days as whole seconds (a test genesis may use a fraction of a day). */
export function daysParamSec(db: DatabaseSync, key: string): number {
  return Math.max(1, Math.round(getNumberParam(db, key) * DAY_SEC));
}
