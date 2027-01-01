import type { D1DatabaseLike } from '../../../types';
import { own, parseJson } from './state-codec';
import type { CollectionKey, GymStateSnapshot, JsonObject, RevisionRow } from './state-types';

interface FieldRow { fieldKey: string; valueJson: string }
interface PresenceRow { collectionKey: string; present: number }
interface RoutineRow { routineId: string; position: number; detailsJson: string }
interface RoutineExerciseRow { routineId: string; position: number; prescriptionJson: string }
interface SessionRow { sessionId: string; position: number; detailsJson: string }
interface SessionExerciseRow { sessionId: string; exercisePosition: number; detailsJson: string }
interface SessionSetRow { sessionId: string; exercisePosition: number; setPosition: number; detailsJson: string }
interface JsonEntityRow { position: number; detailsJson: string }
interface BodyweightRow extends JsonEntityRow { entryId: string }
interface MeasurementRow extends JsonEntityRow { entryId: string }
interface ProfileRow { unit: string | null; language: string | null; theme: string | null }

export const readRevision = (database: D1DatabaseLike, accountId: string): Promise<RevisionRow | null> => database.prepare(
  'SELECT revision, write_id AS writeId, updated_at AS updatedAt, revision_source AS source FROM gym_sync_state WHERE account_id = ?',
).bind(accountId).first<RevisionRow>();

export const readGymRevision = async (database: D1DatabaseLike, accountId: string): Promise<{ rev: number; wid: string | null }> => {
  const row = await readRevision(database, accountId);
  return { rev: row?.revision ?? 0, wid: row?.writeId ?? null };
};

const readEntityState = async (database: D1DatabaseLike, accountId: string): Promise<JsonObject> => {
  const [profile, fields, settings, presence, routines, routineExercises, sessions, sessionExercises, sessionSets,
    customExercises, bodyweight, measurements, favourites, equipmentProfiles, gymCards, exerciseNotes, exerciseWeights] = await Promise.all([
    database.prepare('SELECT unit, language, theme FROM gym_profile WHERE account_id = ?').bind(accountId).first<ProfileRow>(),
    database.prepare('SELECT field_key AS fieldKey, value_json AS valueJson FROM gym_state_fields WHERE account_id = ?').bind(accountId).all<FieldRow>(),
    database.prepare('SELECT setting_key AS fieldKey, value_json AS valueJson FROM gym_settings WHERE account_id = ?').bind(accountId).all<FieldRow>(),
    database.prepare('SELECT collection_key AS collectionKey, present FROM gym_state_collection_presence WHERE account_id = ?').bind(accountId).all<PresenceRow>(),
    database.prepare('SELECT routine_id AS routineId, position, details_json AS detailsJson FROM gym_routines WHERE account_id = ? ORDER BY position, routine_id').bind(accountId).all<RoutineRow>(),
    database.prepare('SELECT routine_id AS routineId, position, prescription_json AS prescriptionJson FROM gym_routine_exercises WHERE account_id = ? ORDER BY routine_id, position').bind(accountId).all<RoutineExerciseRow>(),
    database.prepare('SELECT session_id AS sessionId, position, details_json AS detailsJson FROM gym_sessions WHERE account_id = ? ORDER BY position, session_id').bind(accountId).all<SessionRow>(),
    database.prepare('SELECT session_id AS sessionId, exercise_position AS exercisePosition, details_json AS detailsJson FROM gym_session_exercises WHERE account_id = ? ORDER BY session_id, exercise_position').bind(accountId).all<SessionExerciseRow>(),
    database.prepare('SELECT session_id AS sessionId, exercise_position AS exercisePosition, set_position AS setPosition, details_json AS detailsJson FROM gym_session_sets WHERE account_id = ? ORDER BY session_id, exercise_position, set_position').bind(accountId).all<SessionSetRow>(),
    database.prepare('SELECT position, details_json AS detailsJson FROM gym_custom_exercises WHERE account_id = ? ORDER BY position, exercise_id').bind(accountId).all<JsonEntityRow>(),
    database.prepare('SELECT entry_id AS entryId, position, details_json AS detailsJson FROM gym_bodyweight WHERE account_id = ? ORDER BY position, entry_id').bind(accountId).all<BodyweightRow>(),
    database.prepare('SELECT entry_id AS entryId, position, values_json AS detailsJson FROM gym_body_measurements WHERE account_id = ? ORDER BY position, entry_id').bind(accountId).all<MeasurementRow>(),
    database.prepare('SELECT exercise_id AS id FROM gym_favourites WHERE account_id = ? ORDER BY position, exercise_id').bind(accountId).all<{ id: string }>(),
    database.prepare('SELECT position, details_json AS detailsJson FROM gym_equipment_profiles WHERE account_id = ? ORDER BY position, profile_id').bind(accountId).all<JsonEntityRow>(),
    database.prepare('SELECT position, details_json AS detailsJson FROM gym_cards WHERE account_id = ? ORDER BY position, card_id').bind(accountId).all<JsonEntityRow>(),
    database.prepare('SELECT exercise_id AS id, note FROM gym_exercise_notes WHERE account_id = ?').bind(accountId).all<{ id: string; note: string }>(),
    database.prepare('SELECT exercise_id AS id, details_json AS detailsJson FROM gym_exercise_weights WHERE account_id = ?').bind(accountId).all<{ id: string; detailsJson: string }>(),
  ]);

  const state: JsonObject = {};
  for (const row of [...settings.results, ...fields.results]) state[row.fieldKey] = parseJson(row.valueJson);
  if (profile?.unit !== null && profile?.unit !== undefined && !own(state, 'unit')) state.unit = profile.unit;
  if (profile?.language !== null && profile?.language !== undefined && !own(state, 'lang')) state.lang = profile.language;
  if (profile?.theme !== null && profile?.theme !== undefined && !own(state, 'theme')) state.theme = profile.theme;

  const routineEx = new Map<string, unknown[]>();
  for (const row of routineExercises.results) {
    const values = routineEx.get(row.routineId) ?? [];
    values.push(parseJson(row.prescriptionJson));
    routineEx.set(row.routineId, values);
  }
  const routineRows = routines.results.map((row) => ({ ...parseJson<JsonObject>(row.detailsJson), ex: routineEx.get(row.routineId) ?? [] }));

  const setRows = new Map<string, Map<number, unknown[]>>();
  for (const row of sessionSets.results) {
    const byPosition = setRows.get(row.sessionId) ?? new Map<number, unknown[]>();
    const values = byPosition.get(row.exercisePosition) ?? [];
    values.push(parseJson(row.detailsJson));
    byPosition.set(row.exercisePosition, values);
    setRows.set(row.sessionId, byPosition);
  }
  const entries = new Map<string, unknown[]>();
  for (const row of sessionExercises.results) {
    const byPosition = setRows.get(row.sessionId);
    const value = { ...parseJson<JsonObject>(row.detailsJson), sets: byPosition?.get(row.exercisePosition) ?? [] };
    const values = entries.get(row.sessionId) ?? [];
    values.push(value);
    entries.set(row.sessionId, values);
  }
  const sessionRows = sessions.results.map((row) => ({ ...parseJson<JsonObject>(row.detailsJson), entries: entries.get(row.sessionId) ?? [] }));

  const presenceMap = new Map(presence.results.map((row) => [row.collectionKey, row.present === 1]));
  const includeCollection = (key: CollectionKey, values: unknown[]): void => {
    if (presenceMap.get(key) === true || (presenceMap.get(key) === undefined && values.length > 0)) state[key] = values;
  };
  includeCollection('routines', routineRows);
  includeCollection('workouts', sessionRows);
  includeCollection('bodyweight', bodyweight.results.map((row) => parseJson(row.detailsJson)));
  includeCollection('measurements', measurements.results.map((row) => parseJson(row.detailsJson)));
  includeCollection('customEx', customExercises.results.map((row) => parseJson(row.detailsJson)));
  includeCollection('favEx', favourites.results.map((row) => row.id));
  includeCollection('equipProfiles', equipmentProfiles.results.map((row) => parseJson(row.detailsJson)));
  includeCollection('gymCards', gymCards.results.map((row) => parseJson(row.detailsJson)));

  const notes = Object.fromEntries(exerciseNotes.results.map((row) => [row.id, row.note]));
  if (presenceMap.get('exNotes') === true || (presenceMap.get('exNotes') === undefined && exerciseNotes.results.length > 0)) state.exNotes = notes;
  const weights = Object.fromEntries(exerciseWeights.results.map((row) => [row.id, parseJson(row.detailsJson)]));
  if (presenceMap.get('exWeights') === true || (presenceMap.get('exWeights') === undefined && exerciseWeights.results.length > 0)) state.exWeights = weights;
  return state;
};

export const readGymState = async (database: D1DatabaseLike, accountId: string): Promise<GymStateSnapshot> => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await readRevision(database, accountId);
    const data = await readEntityState(database, accountId);
    const after = await readRevision(database, accountId);
    if (before?.revision !== after?.revision || before?.writeId !== after?.writeId || before?.source !== after?.source) continue;
    const rev = after?.revision ?? 0;
    if (rev === 0) return { state: null, rev, wid: null, updatedAt: after?.updatedAt ?? null, source: after?.source ?? 'pwa' };
    const state = { ...data, _rev: rev, ...(after?.writeId ? { _wid: after.writeId } : {}) };
    return { state, rev, wid: after?.writeId ?? null, updatedAt: after?.updatedAt ?? null, source: after?.source ?? 'pwa' };
  }
  throw new Error('snapshot_changed_during_read');
};
