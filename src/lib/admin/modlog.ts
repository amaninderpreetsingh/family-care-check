import type { D1PreparedStatement } from '@cloudflare/workers-types';
import { env } from '../env';

export interface LogEntry {
  /** What changed: 'config', 'review', 'correction_request' and so on. */
  objectType: string;
  objectId: string;
  action: string;
  facilityId?: string;
  reason?: string;
  details?: Record<string, unknown>;
}

/**
 * The moderation_log row for something the owner did. Run it in the same batch as
 * the change, so neither is saved without the other:
 *
 *   await env.DB.batch([ownerLog({ ... }), env.DB.prepare('UPDATE ...')]);
 *
 * Rows can't be erased: never log review text, names or emails.
 */
export function ownerLog({ objectType, objectId, action, facilityId, reason, details }: LogEntry): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO moderation_log (actor, object_type, object_id, facility_id, action, reason, details_json)
     VALUES ('owner', ?, ?, ?, ?, ?, ?)`,
  ).bind(objectType, objectId, facilityId ?? null, action, reason ?? null, details ? JSON.stringify(details) : null);
}
