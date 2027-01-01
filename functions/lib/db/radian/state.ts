import type { D1DatabaseLike, D1PreparedStatementLike } from '../../../types';
import {
  applySyncChanges,
  asNumber,
  bytesOf,
  diffEncodedState,
  encodeState,
  gymStateToChanges,
  mediaHashesInState,
  mergeAbsentFields,
  omit,
  parseJson,
  removedEntities,
  stableStringify,
  validSyncChanges,
} from './state-codec';
import { readGymRevision, readGymState } from './state-read';
import {
  LOCAL_FIELDS,
  MAX_COLLECTION_ROWS,
  MAX_DOCUMENT_BYTES,
  MAX_FIELD_BYTES,
  MAX_ROUTINE_EXERCISES,
  MAX_SESSION_EXERCISES,
  MAX_SESSION_SETS,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_CHANGES,
  MAX_SYNC_CHANGE_BYTES,
  type GymStateSnapshot,
  type GymSyncChange,
  type ReceiptRow,
  type WriteGymChangesOptions,
  type WriteGymStateOptions,
  type WriteGymStateResult,
} from './state-types';

export {
  MAX_COLLECTION_ROWS,
  MAX_DOCUMENT_BYTES,
  MAX_FIELD_BYTES,
  MAX_ROUTINE_EXERCISES,
  MAX_SESSION_EXERCISES,
  MAX_SESSION_SETS,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_CHANGES,
  MAX_SYNC_CHANGE_BYTES,
  gymStateToChanges,
  mediaHashesInState,
  readGymRevision,
  readGymState,
  type GymStateSnapshot,
  type GymSyncChange,
  type WriteGymChangesOptions,
  type WriteGymStateOptions,
  type WriteGymStateResult,
};

const GUARD = `EXISTS (
  SELECT 1 FROM gym_sync_state
   WHERE account_id = ? AND revision = ? AND write_id = ?
)`;
const MCP_ACCESS_TOKEN_GUARD = `EXISTS (
  SELECT 1 FROM mcp_tokens t JOIN users u ON u.id = t.user_id
   WHERE t.token_hash = ? AND t.user_id = ? AND t.client_id = ? AND t.token_type = 'access'
     AND t.revoked_at IS NULL AND t.expires_at > ? AND u.disabled = 0
)`;

const jsonArray = (value: unknown[]): string => JSON.stringify(value);

const sha256 = async (value: string): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return Array.from(digest, (part) => part.toString(16).padStart(2, '0')).join('');
};

const writeStatement = (database: D1DatabaseLike, sql: string, values: unknown[], accountId: string, revision: number, writeId: string): D1PreparedStatementLike =>
  database.prepare(sql).bind(...values, accountId, revision, writeId);

const deleteIds = (database: D1DatabaseLike, table: string, column: string, ids: string[], accountId: string, revision: number, writeId: string): D1PreparedStatementLike | null =>
  ids.length ? writeStatement(database,
    `DELETE FROM ${table} WHERE account_id = ? AND ${column} IN (SELECT value FROM json_each(?)) AND ${GUARD}`,
    [accountId, jsonArray(ids)], accountId, revision, writeId) : null;

const jsonInsert = (
  database: D1DatabaseLike,
  sql: string,
  accountId: string,
  revision: number,
  writeId: string,
  rows: unknown[],
  withRevision = true,
): D1PreparedStatementLike => writeStatement(database, sql, withRevision ? [accountId, revision, jsonArray(rows)] : [accountId, jsonArray(rows)], accountId, revision, writeId);

export const writeGymState = async (
  database: D1DatabaseLike,
  accountId: string,
  options: WriteGymStateOptions,
): Promise<WriteGymStateResult> => {
  const incoming = encodeState(options.state, options.allowLarge === true);
  if (typeof incoming === 'string') return { ok: false, error: incoming };
  if (options.baseRev != null && (!Number.isSafeInteger(options.baseRev) || options.baseRev < 0)) return { ok: false, error: 'invalid_base_revision' };
  if (options.baseWid != null && (typeof options.baseWid !== 'string' || options.baseWid.length > 128)) return { ok: false, error: 'invalid_base_write_id' };
  if (options.mcp?.restoreRevisionId !== undefined
    && (typeof options.mcp.restoreRevisionId !== 'string' || !options.mcp.restoreRevisionId || options.mcp.restoreRevisionId.length > 128)) {
    return { ok: false, error: 'invalid_restore_revision' };
  }

  const requestedRev = options.baseRev ?? 0;
  const hasRequestedWid = options.baseWid !== undefined;
  const requestedWid = options.baseWid ?? null;
  if (options.operationId !== undefined && (typeof options.operationId !== 'string' || !/^[\w-]{1,128}$/.test(options.operationId))) {
    return { ok: false, error: 'invalid_operation_id' };
  }
  const fingerprint = options.changeFingerprint ?? await sha256(stableStringify({
    baseRev: requestedRev,
    ...(hasRequestedWid ? { baseWid: requestedWid } : {}),
    state: incoming.state,
  }));
  const operationId = options.operationId ?? `doc-${fingerprint}`;
  const priorReceipt = await database.prepare(
    'SELECT fingerprint, revision, write_id AS writeId FROM gym_sync_receipts WHERE account_id = ? AND operation_id = ?',
  ).bind(accountId, operationId).first<ReceiptRow>();
  if (priorReceipt && !options.mcp) {
    if (priorReceipt.fingerprint !== fingerprint) return { ok: false, error: 'operation_id_reused' };
    return { ok: true, rev: priorReceipt.revision, wid: priorReceipt.writeId, replayed: true };
  }

  const current = await readGymState(database, accountId);
  if (current.rev !== requestedRev || (hasRequestedWid && current.wid !== requestedWid)) return { ok: false, conflict: current };
  const compareWid = hasRequestedWid ? requestedWid : current.wid;
  let encoded = options.replaceDocument ? incoming : encodeState(mergeAbsentFields(current.state, incoming.state), options.allowLarge === true);
  if (typeof encoded === 'string') return { ok: false, error: encoded };
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.parse(now) + 30 * 24 * 60 * 60 * 1000).toISOString();
  if (current.state && stableStringify(omit(current.state, [...LOCAL_FIELDS])) === stableStringify(encoded.state)) {
    if (options.mcp) {
      const tokenGuard = options.mcp.tokenHash !== undefined ? ` AND ${MCP_ACCESS_TOKEN_GUARD}` : '';
      const tokenValues = options.mcp.tokenHash !== undefined
        ? [options.mcp.tokenHash, accountId, options.mcp.clientId, now]
        : [];
      const recordGuard = `EXISTS (SELECT 1 FROM gym_sync_state WHERE account_id = ? AND revision = ? AND write_id IS ?${tokenGuard})`;
      const pendingGuard = options.mcp.pendingChangeId
        ? ` AND EXISTS (SELECT 1 FROM gym_mcp_pending_changes
           WHERE account_id = ? AND client_id = ? AND change_id = ? AND used_at IS NULL AND expires_at > ?)`
        : '';
      const pendingValues = options.mcp.pendingChangeId
        ? [accountId, options.mcp.clientId, options.mcp.pendingChangeId, now]
        : [];
      const restoreGuard = options.mcp.restoreRevisionId !== undefined
        ? ` AND EXISTS (SELECT 1 FROM gym_mcp_revisions
           WHERE account_id = ? AND revision_id = ? AND expires_at > ?)`
        : '';
      const restoreValues = options.mcp.restoreRevisionId !== undefined
        ? [accountId, options.mcp.restoreRevisionId, now]
        : [];
      const results = await database.batch([
        database.prepare(
          `INSERT OR IGNORE INTO gym_mcp_operations (account_id, operation_id, client_id, fingerprint, revision, result_json, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${recordGuard}${pendingGuard}${restoreGuard}`,
        ).bind(accountId, options.mcp.operationId, options.mcp.clientId, options.mcp.fingerprint, current.rev,
          JSON.stringify({ ...options.mcp.result, rev: current.rev, wid: current.wid,
            ...(options.mcp.restoreRevisionId !== undefined
              ? { ...(current.wid ? { revisionId: current.wid } : {}), updatedAt: current.updatedAt }
              : {}) }), now, accountId, current.rev, current.wid,
          ...tokenValues, ...pendingValues, ...restoreValues),
        database.prepare(
          `INSERT OR IGNORE INTO gym_mcp_audit (event_id, account_id, client_id, tool_name, action, outcome, summary_json, created_at)
           SELECT ?, ?, ?, ?, 'write', 'nochange', ?, ? WHERE ${recordGuard}${pendingGuard}${restoreGuard} AND changes() = 1`,
        ).bind(options.mcp.eventId, accountId, options.mcp.clientId, options.mcp.toolName,
          JSON.stringify(options.mcp.summary), now, accountId, current.rev, current.wid,
          ...tokenValues, ...pendingValues, ...restoreValues),
        ...(options.mcp.restoreRevisionId !== undefined ? [database.prepare(
          `UPDATE gym_mcp_revisions SET restored_at = COALESCE(restored_at, ?)
            WHERE account_id = ? AND revision_id = ? AND expires_at > ?
              AND ${recordGuard}
              AND EXISTS (SELECT 1 FROM gym_mcp_operations
                WHERE account_id = ? AND client_id = ? AND operation_id = ? AND fingerprint = ?)`,
        ).bind(now, accountId, options.mcp.restoreRevisionId, now, accountId, current.rev, current.wid,
          ...tokenValues, accountId, options.mcp.clientId, options.mcp.operationId, options.mcp.fingerprint)] : []),
        ...(options.mcp.pendingChangeId ? [database.prepare(
          `UPDATE gym_mcp_pending_changes SET used_at = ?
            WHERE account_id = ? AND client_id = ? AND change_id = ? AND used_at IS NULL AND expires_at > ?
              AND ${recordGuard}${restoreGuard} AND changes() = 1`,
        ).bind(now, accountId, options.mcp.clientId, options.mcp.pendingChangeId, now,
          accountId, current.rev, current.wid, ...tokenValues, ...restoreValues)] : []),
      ]);
      const recorded = (results[0]?.meta?.changes ?? 0) === 1
        && (results[1]?.meta?.changes ?? 0) === 1
        && (!options.mcp.pendingChangeId || (results[2]?.meta?.changes ?? 0) === 1);
      if (!recorded) {
        const receipt = await database.prepare(
          'SELECT fingerprint, result_json AS resultJson FROM gym_mcp_operations WHERE account_id = ? AND client_id = ? AND operation_id = ?',
        ).bind(accountId, options.mcp.clientId, options.mcp.operationId).first<{ fingerprint: string; resultJson: string }>();
        if (receipt) {
          if (receipt.fingerprint !== options.mcp.fingerprint) return { ok: false, error: 'operation_id_reused' };
          const saved = parseJson<{ rev: number; wid: string | null }>(receipt.resultJson);
          return { ok: true, rev: saved.rev, wid: saved.wid ?? '', replayed: true };
        }
        const latest = await readGymState(database, accountId);
        if (latest.rev !== current.rev || latest.wid !== current.wid) return { ok: false, conflict: latest };
        return { ok: false, error: options.mcp.pendingChangeId ? 'change_unavailable'
          : options.mcp.restoreRevisionId !== undefined ? 'revision_unavailable' : 'write_unavailable' };
      }
    }
    return { ok: true, rev: current.rev, wid: current.wid ?? '', replayed: false };
  }

  const previousEncoded = encodeState(current.state ?? {}, true);
  if (typeof previousEncoded === 'string') return { ok: false, error: 'invalid_stored_state' };
  const rowDiff = diffEncodedState(previousEncoded, encoded);
  encoded = rowDiff.encoded;

  const writeId = crypto.randomUUID();
  const revision = current.rev + 1;
  const deleted = removedEntities(current.state, encoded.state);
  const stateTimestamp = asNumber(encoded.state._ts);
  const resetAt = asNumber(encoded.state.resetAt);
  const profile = {
    unit: encoded.state.unit === undefined ? null : encoded.state.unit,
    language: encoded.state.lang === undefined ? null : encoded.state.lang,
    theme: encoded.state.theme === undefined ? null : encoded.state.theme,
  };
  if (profile.unit !== null && profile.unit !== 'kg' && profile.unit !== 'lb') return { ok: false, error: 'invalid_unit' };
  if (profile.language !== null && typeof profile.language !== 'string') return { ok: false, error: 'invalid_language' };
  if (profile.theme !== null && typeof profile.theme !== 'string') return { ok: false, error: 'invalid_theme' };

  const activeJson = jsonArray(encoded.activeEntities);
  const mediaIds = [...mediaHashesInState(encoded.state)];
  const mediaJson = jsonArray(mediaIds);
  const mediaGuard = ` AND NOT EXISTS (
    SELECT 1 FROM gym_media_cleanup_objects q JOIN gym_media_objects m ON m.object_key = q.object_key
      JOIN json_each(?) requested ON requested.value = m.media_id
     WHERE m.account_id = ? AND q.deleting_at IS NOT NULL
  )`;
  const pendingChangeGuard = options.mcp?.pendingChangeId
    ? ` AND EXISTS (SELECT 1 FROM gym_mcp_pending_changes
       WHERE account_id = ? AND client_id = ? AND change_id = ? AND used_at IS NULL AND expires_at > ?)`
    : '';
  const restoreRevisionGuard = options.mcp?.restoreRevisionId !== undefined
    ? ` AND EXISTS (SELECT 1 FROM gym_mcp_revisions
       WHERE account_id = ? AND revision_id = ? AND expires_at > ?)`
    : '';
  const tokenGuard = options.mcp?.tokenHash !== undefined ? ` AND ${MCP_ACCESS_TOKEN_GUARD}` : '';
  const tokenValues = options.mcp?.tokenHash !== undefined
    ? [options.mcp.tokenHash, accountId, options.mcp.clientId, now]
    : [];
  const initializeState = options.mcp?.tokenHash !== undefined
    ? database.prepare(`INSERT OR IGNORE INTO gym_sync_state (account_id, revision, updated_at)
        SELECT ?, 0, ? WHERE ${MCP_ACCESS_TOKEN_GUARD}`).bind(accountId, now, ...tokenValues)
    : database.prepare('INSERT OR IGNORE INTO gym_sync_state (account_id, revision, updated_at) VALUES (?, 0, ?)').bind(accountId, now);
  const statements: D1PreparedStatementLike[] = [
    initializeState,
    database.prepare(
      `UPDATE gym_sync_state SET revision = revision + 1, write_id = ?, updated_at = ?, state_timestamp = ?, reset_at = ?, revision_source = ?
        WHERE account_id = ? AND revision = ? AND write_id IS ?${pendingChangeGuard}${restoreRevisionGuard}${tokenGuard}${mediaGuard}`,
    ).bind(writeId, now, stateTimestamp, resetAt, options.mcp ? 'mcp' : 'pwa', accountId, requestedRev, compareWid,
      ...(options.mcp?.pendingChangeId ? [accountId, options.mcp.clientId, options.mcp.pendingChangeId, now] : []),
      ...(options.mcp?.restoreRevisionId !== undefined ? [accountId, options.mcp.restoreRevisionId, now] : []),
      ...tokenValues, mediaJson, accountId),
  ];
  statements.push(writeStatement(database,
    `DELETE FROM gym_mcp_revisions WHERE account_id = ? AND revision_id IN (
       SELECT revision_id FROM gym_mcp_revisions WHERE account_id = ? AND expires_at <= ? AND revision != ? LIMIT 100
     ) AND ${GUARD}`,
    [accountId, accountId, now, current.rev], accountId, revision, writeId));
  if (current.state && bytesOf(JSON.stringify(omit(current.state, [...LOCAL_FIELDS]))) <= MAX_DOCUMENT_BYTES) statements.push(writeStatement(database,
    `INSERT INTO gym_mcp_revisions
      (account_id, revision, revision_id, write_id, source, state_json, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${GUARD}
     ON CONFLICT(account_id, revision) DO UPDATE SET
       write_id = excluded.write_id,
       source = excluded.source,
       state_json = excluded.state_json,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`,
    [accountId, current.rev, current.wid ?? crypto.randomUUID(), current.wid, current.source,
      JSON.stringify(omit(current.state, [...LOCAL_FIELDS])), current.updatedAt ?? now, expiresAt],
    accountId, revision, writeId));
  for (const [table, column] of [
    ['gym_routines', 'routine_id'], ['gym_sessions', 'session_id'], ['gym_bodyweight', 'entry_id'],
    ['gym_body_measurements', 'entry_id'], ['gym_custom_exercises', 'exercise_id'], ['gym_favourites', 'exercise_id'],
    ['gym_equipment_profiles', 'profile_id'], ['gym_cards', 'card_id'], ['gym_exercise_notes', 'exercise_id'],
    ['gym_exercise_weights', 'exercise_id'], ['gym_state_fields', 'field_key'], ['gym_settings', 'setting_key'],
  ]) {
    const ids = table === 'gym_settings' ? rowDiff.deleted.gym_state_fields : rowDiff.deleted[table];
    const statement = deleteIds(database, table, column, ids ?? [], accountId, revision, writeId);
    if (statement) statements.push(statement);
  }
  const presenceDelete = deleteIds(database, 'gym_state_collection_presence', 'collection_key',
    rowDiff.encoded.presence.map((row) => row.key), accountId, revision, writeId);
  if (presenceDelete) statements.push(presenceDelete);
  if (rowDiff.profileChanged) statements.push(writeStatement(database,
    `INSERT INTO gym_profile (account_id, unit, language, theme, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE ${GUARD}
     ON CONFLICT(account_id) DO UPDATE SET unit = excluded.unit, language = excluded.language,
       theme = excluded.theme, updated_at = excluded.updated_at`,
    [accountId, profile.unit, profile.language, profile.theme, now, now], accountId, revision, writeId));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_state_fields (account_id, field_key, value_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.key'), json_extract(item.value, '$.json'), ?
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.fields));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_state_collection_presence (account_id, collection_key, present)
     SELECT ?, json_extract(item.value, '$.key'), json_extract(item.value, '$.present')
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.presence, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_routines (account_id, routine_id, position, name, day_key, progression_json, details_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.name'),
       json_extract(item.value, '$.dayKey'), json_extract(item.value, '$.progressionJson'), json_extract(item.value, '$.detailsJson'), ?
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.routines));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_routine_exercises (account_id, routine_id, exercise_id, position, prescription_json)
     SELECT ?, json_extract(item.value, '$.routineId'), json_extract(item.value, '$.exerciseId'), json_extract(item.value, '$.position'),
       json_extract(item.value, '$.prescriptionJson') FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.routineExercises, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_sessions (account_id, session_id, position, routine_id, session_date, started_at, completed_at, note, details_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.routineId'),
       json_extract(item.value, '$.date'), json_extract(item.value, '$.startedAt'), json_extract(item.value, '$.completedAt'),
       json_extract(item.value, '$.note'), json_extract(item.value, '$.detailsJson'), ?
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.sessions));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_session_exercises (account_id, session_id, exercise_position, exercise_id, name, note, details_json)
     SELECT ?, json_extract(item.value, '$.sessionId'), json_extract(item.value, '$.position'), json_extract(item.value, '$.exerciseId'),
       json_extract(item.value, '$.name'), json_extract(item.value, '$.note'), json_extract(item.value, '$.detailsJson')
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.sessionExercises, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_session_sets (account_id, session_id, exercise_position, set_position, set_type, reps, load, duration_seconds,
       distance, speed, effort, rest_seconds, completed, details_json)
     SELECT ?, json_extract(item.value, '$.sessionId'), json_extract(item.value, '$.exercisePosition'), json_extract(item.value, '$.position'),
       json_extract(item.value, '$.type'), json_extract(item.value, '$.reps'), json_extract(item.value, '$.load'),
       json_extract(item.value, '$.duration'), json_extract(item.value, '$.distance'), json_extract(item.value, '$.speed'),
       json_extract(item.value, '$.effort'), json_extract(item.value, '$.rest'), json_extract(item.value, '$.completed'),
       json_extract(item.value, '$.detailsJson') FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.sessionSets, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_bodyweight (account_id, entry_id, position, measured_on, weight, unit, details_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.date'),
       json_extract(item.value, '$.weight'), json_extract(item.value, '$.unit'), json_extract(item.value, '$.detailsJson'), ?
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.bodyweight));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_body_measurements (account_id, entry_id, position, measured_on, values_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.date'),
       json_extract(item.value, '$.detailsJson'), ? FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.measurements));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_custom_exercises (account_id, exercise_id, position, name, muscle_group, equipment, details_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.name'),
       json_extract(item.value, '$.muscle'), json_extract(item.value, '$.equipment'), json_extract(item.value, '$.detailsJson'), ?
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.customExercises));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_favourites (account_id, exercise_id, position)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position') FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.favourites, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_equipment_profiles (account_id, profile_id, position, details_json)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.detailsJson')
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.equipmentProfiles, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_cards (account_id, card_id, position, details_json)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.position'), json_extract(item.value, '$.detailsJson')
       FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.gymCards, false));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_exercise_notes (account_id, exercise_id, note, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.note'), ? FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.exerciseNotes));
  statements.push(jsonInsert(database,
    `INSERT INTO gym_exercise_weights (account_id, exercise_id, weight, measured_on, details_json, updated_revision)
     SELECT ?, json_extract(item.value, '$.id'), json_extract(item.value, '$.weight'), json_extract(item.value, '$.date'),
       json_extract(item.value, '$.detailsJson'), ? FROM json_each(?) item WHERE ${GUARD}`,
    accountId, revision, writeId, encoded.exerciseWeights));
  statements.push(writeStatement(database,
    `DELETE FROM gym_sync_tombstones WHERE account_id = ? AND EXISTS (
       SELECT 1 FROM json_each(?) active
        WHERE json_extract(active.value, '$.entityType') = entity_type AND json_extract(active.value, '$.entityId') = entity_id
     ) AND ${GUARD}`,
    [accountId, activeJson], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `INSERT INTO gym_sync_tombstones (account_id, entity_type, entity_id, deleted_at, delete_revision)
     SELECT ?, json_extract(item.value, '$.entityType'), json_extract(item.value, '$.entityId'), ?, ?
       FROM json_each(?) item WHERE ${GUARD}
     ON CONFLICT(account_id, entity_type, entity_id) DO UPDATE SET deleted_at = excluded.deleted_at, delete_revision = excluded.delete_revision`,
    [accountId, now, revision, jsonArray(deleted)], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `DELETE FROM gym_media_references WHERE account_id = ? AND owner_type = 'state' AND owner_id = 'document'
      AND media_id NOT IN (SELECT value FROM json_each(?)) AND ${GUARD}`,
    [accountId, mediaJson], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `INSERT OR IGNORE INTO gym_media_references (account_id, media_id, owner_type, owner_id)
     SELECT ?, item.value, 'state', 'document' FROM json_each(?) item
       WHERE EXISTS (SELECT 1 FROM gym_media_objects WHERE account_id = ? AND media_id = item.value)
         AND ${GUARD}`,
    [accountId, mediaJson, accountId], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `DELETE FROM gym_media_cleanup_objects WHERE object_key IN (
       SELECT m.object_key FROM gym_media_objects m JOIN gym_media_references r
         ON r.account_id = m.account_id AND r.media_id = m.media_id
        WHERE m.account_id = ? AND r.owner_type = 'state' AND r.owner_id = 'document'
     ) AND ${GUARD}`,
    [accountId], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `INSERT OR IGNORE INTO gym_media_cleanup_objects (object_key, queued_at, not_before)
     SELECT m.object_key, ?, ? FROM gym_media_objects m
      WHERE m.account_id = ? AND NOT EXISTS (SELECT 1 FROM gym_media_references r
        WHERE r.account_id = m.account_id AND r.media_id = m.media_id)
        AND ${GUARD}`,
    [now, new Date(Date.parse(now) + 24 * 60 * 60 * 1000).toISOString(), accountId], accountId, revision, writeId));
  const changedFieldPaths = options.changes
    ? options.changes.map((change) => JSON.stringify(change))
    : encoded.fieldPaths;
  statements.push(jsonInsert(database,
    `INSERT INTO gym_sync_field_revisions (account_id, field_path, revision)
     SELECT ?, item.value, ? FROM json_each(?) item WHERE ${GUARD}
     ON CONFLICT(account_id, field_path) DO UPDATE SET revision = excluded.revision`,
    accountId, revision, writeId, changedFieldPaths));
  if (options.changes) {
    const changeRows = options.changes.map((change, ordinal) => {
      const deleted = 'deleted' in change && change.deleted === true;
      const json = JSON.stringify(change);
      return { ordinal, path: json, valueJson: deleted ? null : json, deleted: deleted ? 1 : 0 };
    });
    statements.push(writeStatement(database,
      `INSERT INTO gym_sync_changes (account_id, revision, ordinal, operation_id, write_id, field_path, value_json, deleted, created_at)
       SELECT ?, ?, json_extract(item.value, '$.ordinal'), ?, ?, json_extract(item.value, '$.path'),
         json_extract(item.value, '$.valueJson'), json_extract(item.value, '$.deleted'), ?
         FROM json_each(?) item WHERE ${GUARD}`,
      [accountId, revision, operationId, writeId, now, jsonArray(changeRows)], accountId, revision, writeId));
  } else statements.push(writeStatement(database,
    `INSERT INTO gym_sync_changes (account_id, revision, ordinal, operation_id, write_id, field_path, value_json, deleted, created_at)
     SELECT ?, ?, 0, ?, ?, '$document', NULL, 0, ? WHERE ${GUARD}`,
    [accountId, revision, operationId, writeId, now], accountId, revision, writeId));
  statements.push(writeStatement(database,
    `INSERT INTO gym_sync_receipts (account_id, operation_id, fingerprint, revision, write_id, created_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE ${GUARD}`,
    [accountId, operationId, fingerprint, revision, writeId, now], accountId, revision, writeId));
  const currentJson = JSON.stringify(encoded.state);
  if (bytesOf(currentJson) <= MAX_DOCUMENT_BYTES) statements.push(writeStatement(database,
    `INSERT INTO gym_mcp_revisions
      (account_id, revision, revision_id, write_id, source, state_json, created_at, expires_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${GUARD}`,
    [accountId, revision, writeId, writeId, options.mcp ? 'mcp' : 'pwa', currentJson, now, expiresAt],
    accountId, revision, writeId));
  if (options.mcp) {
    const recordGuard = 'EXISTS (SELECT 1 FROM gym_sync_state WHERE account_id = ? AND revision = ? AND write_id = ?)';
    statements.push(database.prepare(
      `INSERT INTO gym_mcp_operations (account_id, operation_id, client_id, fingerprint, revision, result_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${recordGuard}`,
    ).bind(accountId, options.mcp.operationId, options.mcp.clientId, options.mcp.fingerprint, revision,
      JSON.stringify({ ...options.mcp.result, rev: revision, wid: writeId,
        ...(options.mcp.restoreRevisionId !== undefined ? { revisionId: writeId } : {}) }), now, accountId, revision, writeId));
    statements.push(database.prepare(
      `INSERT INTO gym_mcp_audit (event_id, account_id, client_id, tool_name, action, outcome, summary_json, created_at)
       SELECT ?, ?, ?, ?, 'write', 'applied', ?, ? WHERE ${recordGuard}`,
    ).bind(options.mcp.eventId, accountId, options.mcp.clientId, options.mcp.toolName,
      JSON.stringify(options.mcp.summary), now, accountId, revision, writeId));
    if (options.mcp.restoreRevisionId !== undefined) statements.push(database.prepare(
      `UPDATE gym_mcp_revisions SET restored_at = COALESCE(restored_at, ?)
        WHERE account_id = ? AND revision_id = ? AND expires_at > ? AND ${recordGuard}
          AND EXISTS (SELECT 1 FROM gym_mcp_operations
            WHERE account_id = ? AND client_id = ? AND operation_id = ? AND fingerprint = ?)`,
    ).bind(now, accountId, options.mcp.restoreRevisionId, now, accountId, revision, writeId,
      accountId, options.mcp.clientId, options.mcp.operationId, options.mcp.fingerprint));
    if (options.mcp.pendingChangeId) statements.push(database.prepare(
      `UPDATE gym_mcp_pending_changes SET used_at = ?
        WHERE account_id = ? AND client_id = ? AND change_id = ? AND used_at IS NULL AND expires_at > ? AND ${recordGuard}`,
    ).bind(now, accountId, options.mcp.clientId, options.mcp.pendingChangeId, now, accountId, revision, writeId));
  }

  const results = await database.batch(statements);
  if ((results[1]?.meta?.changes ?? 0) === 1) return { ok: true, rev: revision, wid: writeId, replayed: false };

  const cleanupInProgress = await database.prepare(
    `SELECT 1 AS present FROM gym_media_cleanup_objects q JOIN gym_media_objects m ON m.object_key = q.object_key
      JOIN json_each(?) requested ON requested.value = m.media_id
     WHERE m.account_id = ? AND q.deleting_at IS NOT NULL LIMIT 1`,
  ).bind(mediaJson, accountId).first<{ present: number }>();
  if (cleanupInProgress) return { ok: false, error: 'media_cleanup_in_progress' };

  const racedReceipt = await database.prepare(
    'SELECT fingerprint, revision, write_id AS writeId FROM gym_sync_receipts WHERE account_id = ? AND operation_id = ?',
  ).bind(accountId, operationId).first<ReceiptRow>();
  if (racedReceipt && !options.mcp) {
    if (racedReceipt.fingerprint !== fingerprint) return { ok: false, error: 'operation_id_reused' };
    return { ok: true, rev: racedReceipt.revision, wid: racedReceipt.writeId, replayed: true };
  }
  if (options.mcp?.restoreRevisionId !== undefined) {
    const available = await database.prepare(
      'SELECT 1 AS present FROM gym_mcp_revisions WHERE account_id = ? AND revision_id = ? AND expires_at > ?',
    ).bind(accountId, options.mcp.restoreRevisionId, now).first<{ present: number }>();
    if (!available) return { ok: false, error: 'revision_unavailable' };
  }
  return { ok: false, conflict: await readGymState(database, accountId) };
};

export const writeGymChanges = async (
  database: D1DatabaseLike,
  accountId: string,
  options: WriteGymChangesOptions,
): Promise<WriteGymStateResult> => {
  if (!Number.isSafeInteger(options.baseRev) || options.baseRev < 0) return { ok: false, error: 'invalid_base_revision' };
  if (options.baseWid !== null && (typeof options.baseWid !== 'string' || !options.baseWid || options.baseWid.length > 128)) {
    return { ok: false, error: 'invalid_base_write_id' };
  }
  if (typeof options.operationId !== 'string' || !/^[\w-]{1,128}$/.test(options.operationId)) return { ok: false, error: 'invalid_operation_id' };
  if (!validSyncChanges(options.changes)) return { ok: false, error: 'invalid_changes' };
  const fingerprint = await sha256(stableStringify({ baseRev: options.baseRev, baseWid: options.baseWid, changes: options.changes }));
  const receipt = await database.prepare(
    'SELECT fingerprint, revision, write_id AS writeId FROM gym_sync_receipts WHERE account_id = ? AND operation_id = ?',
  ).bind(accountId, options.operationId).first<ReceiptRow>();
  if (receipt) {
    if (receipt.fingerprint !== fingerprint) return { ok: false, error: 'operation_id_reused' };
    return { ok: true, rev: receipt.revision, wid: receipt.writeId, replayed: true };
  }
  const snapshot = await readGymState(database, accountId);
  if (snapshot.rev !== options.baseRev || snapshot.wid !== options.baseWid) return { ok: false, conflict: snapshot };
  return writeGymState(database, accountId, {
    state: applySyncChanges(snapshot.state, options.changes),
    baseRev: options.baseRev,
    baseWid: options.baseWid,
    replaceDocument: true,
    allowLarge: true,
    operationId: options.operationId,
    changeFingerprint: fingerprint,
    changes: options.changes,
  });
};
