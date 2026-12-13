import { enforceAuthRateLimit, getAuthenticatedContext, isRecord, json } from '../../lib/auth';
import { MAX_SYNC_BATCH_BYTES, MAX_SYNC_BATCH_CHANGES, readGymRevision, writeGymChanges } from '../../lib/db/radian/state';
import { readSmallText } from '../../lib/radian-api/request';
import type { GymSyncChange } from '../../lib/db/radian/state';
import type { SyncContext } from '../../types';

const MAX_REQUEST_BYTES = MAX_SYNC_BATCH_BYTES + 1024;
interface ChangeRow { revision: number; writeId: string | null; fieldPath: string; valueJson: string | null; deleted: number }

const snapshotRequired = (rev: number, wid: string | null): Response => json({ version: 2, snapshotRequired: true, rev, wid });

export const onRequestGet = async (context: SyncContext): Promise<Response> => {
  const authenticated = await getAuthenticatedContext(context);
  if (authenticated instanceof Response) return authenticated;
  const limited = await enforceAuthRateLimit(context, 'sync-get', authenticated.user.id);
  if (limited) return limited;
  const url = new URL(context.request.url);
  const after = Number(url.searchParams.get('after'));
  const suppliedWid = url.searchParams.get('wid');
  if (url.searchParams.get('v') !== '2' || !Number.isSafeInteger(after) || after < 0
    || (suppliedWid !== null && suppliedWid.length > 128)) return json({ error: 'invalid_cursor' }, 400);
  const database = authenticated.env.DB!;
  const current = await readGymRevision(database, authenticated.user.id);
  if (after > current.rev || (after === current.rev && suppliedWid !== null && suppliedWid !== (current.wid ?? ''))) {
    return snapshotRequired(current.rev, current.wid);
  }
  if (after === current.rev) return json({ version: 2, rev: current.rev, wid: current.wid, changes: [], more: false });
  if (after > 0) {
    const base = await database.prepare(
      'SELECT write_id AS writeId FROM gym_sync_changes WHERE account_id = ? AND revision = ? ORDER BY ordinal LIMIT 1',
    ).bind(authenticated.user.id, after).first<{ writeId: string | null }>();
    if (!base?.writeId || (suppliedWid !== null && suppliedWid !== base.writeId)) return snapshotRequired(current.rev, current.wid);
  }
  const rows = await database.prepare(
    `SELECT revision, write_id AS writeId, field_path AS fieldPath, value_json AS valueJson, deleted
       FROM gym_sync_changes WHERE account_id = ? AND revision > ? ORDER BY revision, ordinal LIMIT ?`,
  ).bind(authenticated.user.id, after, MAX_SYNC_BATCH_CHANGES + 1).all<ChangeRow>();
  if (!rows.results.length) return snapshotRequired(current.rev, current.wid);

  const byRevision = new Map<number, ChangeRow[]>();
  for (const row of rows.results) {
    const bucket = byRevision.get(row.revision);
    if (bucket) bucket.push(row);
    else byRevision.set(row.revision, [row]);
  }
  const revisions = [...byRevision.keys()];
  if (rows.results.length > MAX_SYNC_BATCH_CHANGES) {
    if (revisions.length <= 1) return snapshotRequired(current.rev, current.wid);
    // Drop the final revision when truncated at the query limit so we never emit a partial revision.
    byRevision.delete(revisions.pop()!);
  }

  const encoder = new TextEncoder();
  const changes: GymSyncChange[] = [];
  let bytes = 0;
  let lastRev = after;
  let lastWid: string | null = null;
  let expectedRev = after + 1;

  for (const revision of revisions) {
    if (revision !== expectedRev) break;
    const group = byRevision.get(revision)!;
    if (group.some((row) => !row.writeId || row.fieldPath === '$document')) break;
    if (changes.length + group.length > MAX_SYNC_BATCH_CHANGES) break;

    const parsed: GymSyncChange[] = [];
    let groupBytes = 0;
    let valid = true;
    try {
      for (const row of group) {
        const value = JSON.parse(row.valueJson ?? row.fieldPath) as GymSyncChange;
        groupBytes += encoder.encode(JSON.stringify(value)).byteLength;
        parsed.push(value);
      }
    } catch {
      valid = false;
    }
    if (!valid || bytes + groupBytes > MAX_SYNC_BATCH_BYTES) break;

    changes.push(...parsed);
    bytes += groupBytes;
    lastRev = revision;
    lastWid = group[0].writeId!;
    expectedRev = revision + 1;
  }

  if (lastRev === after) return snapshotRequired(current.rev, current.wid);
  return json({ version: 2, rev: lastRev, wid: lastWid, changes, more: lastRev < current.rev });
};

export const onRequestPost = async (context: SyncContext): Promise<Response> => {
  const authenticated = await getAuthenticatedContext(context);
  if (authenticated instanceof Response) return authenticated;
  const limited = await enforceAuthRateLimit(context, 'sync-put', authenticated.user.id);
  if (limited) return limited;
  const input = await readSmallText(context.request, MAX_REQUEST_BYTES);
  if (!input.ok) return json({ error: input.reason === 'too-large' ? 'payload_too_large' : 'invalid_json' }, input.reason === 'too-large' ? 413 : 400);
  let body: unknown;
  try { body = JSON.parse(input.value); } catch { return json({ error: 'invalid_json' }, 400); }
  if (!isRecord(body) || body.version !== 2 || !Number.isSafeInteger(body.baseRev)
    || typeof body.operationId !== 'string' || typeof body.baseWid !== 'string' && body.baseWid !== null
    || !Array.isArray(body.changes)) return json({ error: 'invalid_payload' }, 400);
  const result = await writeGymChanges(authenticated.env.DB!, authenticated.user.id, {
    baseRev: body.baseRev as number,
    baseWid: body.baseWid as string | null,
    operationId: body.operationId,
    changes: body.changes as GymSyncChange[],
  });
  if (!result.ok && 'conflict' in result) return json({ error: 'conflict', version: 2, ...result.conflict }, 409);
  if (!result.ok) return json({ error: result.error }, result.error === 'invalid_changes' || result.error === 'invalid_base_revision'
    || result.error === 'invalid_base_write_id' || result.error === 'invalid_operation_id' ? 400
    : result.error === 'media_cleanup_in_progress' ? 409 : 413);
  return json({ version: 2, rev: result.rev, wid: result.wid, replayed: result.replayed });
};
