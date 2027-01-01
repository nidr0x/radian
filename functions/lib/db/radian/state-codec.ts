import {
  ARRAY_FIELDS,
  LOCAL_FIELDS,
  MAP_FIELDS,
  MAX_COLLECTION_ROWS,
  MAX_DOCUMENT_BYTES,
  MAX_FIELD_BYTES,
  MAX_ROUTINE_EXERCISES,
  MAX_SESSION_EXERCISES,
  MAX_SESSION_SETS,
  MAX_SYNC_BATCH_BYTES,
  MAX_SYNC_BATCH_CHANGES,
  MAX_SYNC_CHANGE_BYTES,
  type CollectionKey,
  type EncodedState,
  type GymSyncChange,
  type JsonObject,
  type Tombstone,
} from './state-types';

export const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value);
export const own = (value: JsonObject, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
export const omit = (value: JsonObject, keys: string[]): JsonObject => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
export const bytesOf = (value: string): number => new TextEncoder().encode(value).byteLength;

export const mediaHashesInState = (value: unknown, found = new Set<string>()): Set<string> => {
  if (typeof value === 'string' && /^[a-f\d]{64}$/i.test(value)) found.add(value.toLowerCase());
  else if (Array.isArray(value)) for (const item of value) mediaHashesInState(item, found);
  else if (isObject(value)) for (const item of Object.values(value)) mediaHashesInState(item, found);
  return found;
};

export const parseJson = <T>(value: string): T => {
  try { return JSON.parse(value) as T; } catch { throw new Error('invalid_stored_state'); }
};

export const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

export const asNumber = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

const asText = (value: unknown): string | null => typeof value === 'string' ? value : null;
const asId = (value: unknown, fallback: string): string => typeof value === 'string' && value.length > 0 ? value : fallback;
const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value);
const isCollectionKey = (value: string): value is CollectionKey => ([...ARRAY_FIELDS, ...MAP_FIELDS] as string[]).includes(value);

const jsonValue = (value: unknown): string => {
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error('invalid_json_value');
  if (bytesOf(result) > MAX_FIELD_BYTES) throw new Error('field_too_large');
  return result;
};

const sameJson = (left: unknown, right: unknown): boolean => stableStringify(left) === stableStringify(right);

const keyedDiff = <T>(before: T[], after: T[], key: (value: T) => string): { changed: T[]; removed: string[] } => {
  const old = new Map(before.map((value) => [key(value), value]));
  const next = new Map(after.map((value) => [key(value), value]));
  return {
    changed: after.filter((value) => !old.has(key(value)) || !sameJson(old.get(key(value)), value)),
    removed: [...old.keys()].filter((id) => !next.has(id)),
  };
};

const changeEntityId = (collection: string, value: unknown): string | null => {
  if (collection === 'favEx') return typeof value === 'string' ? value : null;
  if (!isObject(value)) return null;
  if (collection === 'bodyweight') return `${String(value.d ?? '')}|${String(value.t ?? '')}`;
  if (collection === 'measurements') return asId(value.id, `${String(value.d ?? '')}|${String(value.t ?? '')}`);
  if (collection === 'workouts') return asId(value.id, `${String(value.d ?? '')}|${String(value.start ?? '')}`);
  return typeof value.id === 'string' && value.id ? value.id : null;
};

export const gymStateToChanges = (value: unknown): GymSyncChange[] | string => {
  const encoded = encodeState(value, true);
  if (typeof encoded === 'string') return encoded;
  const state = encoded.state;
  const changes: GymSyncChange[] = [];
  for (const [key, item] of Object.entries(state)) {
    if (isCollectionKey(key)) continue;
    changes.push({ kind: 'field', key, value: item });
  }
  for (const key of [...ARRAY_FIELDS, ...MAP_FIELDS]) {
    changes.push({ kind: 'collection', key, present: own(state, key) });
    if (!own(state, key)) continue;
    if (ARRAY_FIELDS.includes(key as typeof ARRAY_FIELDS[number])) {
      for (const [position, item] of (state[key] as unknown[]).entries()) {
        const id = changeEntityId(key, item);
        if (!id) return `invalid_${key}_id`;
        changes.push({ kind: 'entity', collection: key as typeof ARRAY_FIELDS[number], id, position, value: item });
      }
    } else {
      for (const [entryKey, item] of Object.entries(state[key] as JsonObject))
        changes.push({ kind: 'map', map: key as typeof MAP_FIELDS[number], key: entryKey, value: item });
    }
  }
  if (changes.some((change) => bytesOf(JSON.stringify(change)) > MAX_SYNC_CHANGE_BYTES)) return 'sync_change_too_large';
  return changes;
};

export const validSyncChanges = (changes: unknown): changes is GymSyncChange[] => Array.isArray(changes)
  && changes.length > 0 && changes.length <= MAX_SYNC_BATCH_CHANGES
  && bytesOf(JSON.stringify(changes)) <= MAX_SYNC_BATCH_BYTES
  && changes.every((value) => {
    if (!isObject(value) || bytesOf(JSON.stringify(value)) > MAX_SYNC_CHANGE_BYTES) return false;
    if (value.kind === 'field') return typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 128
      && !LOCAL_FIELDS.has(value.key) && (value.deleted === true || own(value, 'value'));
    if (value.kind === 'collection') return isCollectionKey(String(value.key)) && typeof value.present === 'boolean';
    if (value.kind === 'entity') return (ARRAY_FIELDS as readonly unknown[]).includes(value.collection)
      && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 256
      && (value.deleted === true || (Number.isSafeInteger(value.position) && Number(value.position) >= 0 && own(value, 'value')));
    if (value.kind === 'map') return (MAP_FIELDS as readonly unknown[]).includes(value.map)
      && typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 256
      && (value.deleted === true || own(value, 'value'));
    return false;
  });

export const applySyncChanges = (state: JsonObject | null, changes: GymSyncChange[]): JsonObject => {
  const next: JsonObject = { ...(state ?? {}) };
  for (const change of changes) {
    if (change.kind === 'field') {
      if ('deleted' in change && change.deleted) delete next[change.key];
      else if ('value' in change) next[change.key] = change.value;
    } else if (change.kind === 'collection') {
      if (!change.present) delete next[change.key];
      else if (!own(next, change.key)) next[change.key] = ARRAY_FIELDS.includes(change.key as typeof ARRAY_FIELDS[number]) ? [] : {};
    } else if (change.kind === 'map') {
      const entries = isObject(next[change.map]) ? { ...next[change.map] as JsonObject } : {};
      if ('deleted' in change && change.deleted) delete entries[change.key];
      else if ('value' in change) entries[change.key] = change.value;
      next[change.map] = entries;
    } else {
      const list = Array.isArray(next[change.collection]) ? [...next[change.collection] as unknown[]] : [];
      const index = list.findIndex((item) => changeEntityId(change.collection, item) === change.id);
      if ('deleted' in change && change.deleted) {
        if (index >= 0) list.splice(index, 1);
      } else if ('value' in change && 'position' in change) {
        const value = change.value;
        if (index >= 0) list.splice(index, 1);
        list.splice(Math.min(change.position, list.length), 0, value);
      }
      next[change.collection] = list;
    }
  }
  return next;
};

export const diffEncodedState = (before: EncodedState, after: EncodedState) => {
  const deleted: Record<string, string[]> = {};
  const changed = <T>(table: string, oldRows: T[], nextRows: T[], key: (value: T) => string): T[] => {
    const diff = keyedDiff(oldRows, nextRows, key);
    deleted[table] = [...new Set([...diff.removed, ...diff.changed.map(key)])];
    return diff.changed;
  };
  const changedParents = <T extends { id: string }>(table: string, oldRows: T[], nextRows: T[], oldChildren: unknown[], nextChildren: unknown[], parentId: (child: unknown) => string): T[] => {
    const oldMap = new Map(oldRows.map((row) => [row.id, row]));
    const nextMap = new Map(nextRows.map((row) => [row.id, row]));
    const childrenFor = (rows: unknown[], id: string) => rows.filter((child) => parentId(child) === id);
    const ids = new Set([...oldMap.keys(), ...nextMap.keys()]);
    const touched = [...ids].filter((id) => !oldMap.has(id) || !nextMap.has(id)
      || !sameJson(oldMap.get(id), nextMap.get(id))
      || !sameJson(childrenFor(oldChildren, id), childrenFor(nextChildren, id)));
    deleted[table] = touched;
    return nextRows.filter((row) => touched.includes(row.id));
  };
  const fields = changed('gym_state_fields', before.fields, after.fields, (row) => row.key);
  const oldPresence = new Map(before.presence.map((row) => [row.key, row.present]));
  const presence = after.presence.filter((row) => oldPresence.get(row.key) !== row.present);
  const routines = changedParents('gym_routines', before.routines, after.routines,
    before.routineExercises, after.routineExercises, (row) => (row as EncodedState['routineExercises'][number]).routineId);
  const routineIds = new Set(routines.map((row) => row.id));
  const routineExercises = after.routineExercises.filter((row) => routineIds.has(row.routineId));
  const sessions = changedParents('gym_sessions', before.sessions, after.sessions,
    [...before.sessionExercises, ...before.sessionSets], [...after.sessionExercises, ...after.sessionSets],
    (row) => (row as EncodedState['sessionExercises'][number]).sessionId);
  const sessionIds = new Set(sessions.map((row) => row.id));
  const sessionExercises = after.sessionExercises.filter((row) => sessionIds.has(row.sessionId));
  const sessionSets = after.sessionSets.filter((row) => sessionIds.has(row.sessionId));
  const bodyweight = changed('gym_bodyweight', before.bodyweight, after.bodyweight, (row) => row.id);
  const measurements = changed('gym_body_measurements', before.measurements, after.measurements, (row) => row.id);
  const customExercises = changed('gym_custom_exercises', before.customExercises, after.customExercises, (row) => row.id);
  const favourites = changed('gym_favourites', before.favourites, after.favourites, (row) => row.id);
  const equipmentProfiles = changed('gym_equipment_profiles', before.equipmentProfiles, after.equipmentProfiles, (row) => row.id);
  const gymCards = changed('gym_cards', before.gymCards, after.gymCards, (row) => row.id);
  const exerciseNotes = changed('gym_exercise_notes', before.exerciseNotes, after.exerciseNotes, (row) => row.id);
  const exerciseWeights = changed('gym_exercise_weights', before.exerciseWeights, after.exerciseWeights, (row) => row.id);
  return {
    encoded: {
      ...after, fields, presence, routines, routineExercises, sessions, sessionExercises, sessionSets,
      bodyweight, measurements, customExercises, favourites, equipmentProfiles, gymCards, exerciseNotes, exerciseWeights,
    },
    deleted,
    profileChanged: !sameJson(
      before.state && { unit: before.state.unit ?? null, language: before.state.lang ?? null, theme: before.state.theme ?? null },
      after.state && { unit: after.state.unit ?? null, language: after.state.lang ?? null, theme: after.state.theme ?? null },
    ),
  };
};

export const encodeState = (value: unknown, allowLarge = false): EncodedState | string => {
  if (!isObject(value)) return 'invalid_state';
  const state = omit(value, [...LOCAL_FIELDS]);
  const sourceJson = JSON.stringify(state);
  if (sourceJson === undefined || (!allowLarge && bytesOf(sourceJson) > MAX_DOCUMENT_BYTES)) return 'payload_too_large';
  const fields: EncodedState['fields'] = [];
  const presence: EncodedState['presence'] = [];
  const routines: EncodedState['routines'] = [];
  const routineExercises: EncodedState['routineExercises'] = [];
  const sessions: EncodedState['sessions'] = [];
  const sessionExercises: EncodedState['sessionExercises'] = [];
  const sessionSets: EncodedState['sessionSets'] = [];
  const bodyweight: EncodedState['bodyweight'] = [];
  const measurements: EncodedState['measurements'] = [];
  const customExercises: EncodedState['customExercises'] = [];
  const favourites: EncodedState['favourites'] = [];
  const equipmentProfiles: EncodedState['equipmentProfiles'] = [];
  const gymCards: EncodedState['gymCards'] = [];
  const exerciseNotes: EncodedState['exerciseNotes'] = [];
  const exerciseWeights: EncodedState['exerciseWeights'] = [];
  const fieldPaths: string[] = [];
  const activeEntities: EncodedState['activeEntities'] = [];
  let rowCount = 0;

  for (const key of [...ARRAY_FIELDS, ...MAP_FIELDS]) {
    presence.push({ key, present: own(state, key) ? 1 : 0 });
    if (own(state, key) && (ARRAY_FIELDS.includes(key as typeof ARRAY_FIELDS[number]) ? !Array.isArray(state[key]) : !isObject(state[key]))) return 'invalid_collection';
  }

  for (const [key, item] of Object.entries(state)) {
    if (LOCAL_FIELDS.has(key) || isCollectionKey(key)) continue;
    let valueJson: string;
    try { valueJson = jsonValue(item); } catch (error) { return error instanceof Error ? error.message : 'invalid_state_field'; }
    fields.push({ key, json: valueJson });
    fieldPaths.push(`field/${key}`);
  }

  const routineList = (state.routines as unknown[] | undefined) ?? [];
  if (routineList.length > MAX_COLLECTION_ROWS) return 'too_many_routines';
  const routineIds = new Set<string>();
  for (const [position, value] of routineList.entries()) {
    if (!isObject(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !Array.isArray(value.ex)) return 'invalid_routine';
    if (routineIds.has(value.id)) return 'duplicate_routine_id';
    routineIds.add(value.id);
    if (value.ex.length > MAX_ROUTINE_EXERCISES) return 'too_many_routine_exercises';
    const detailsJson = jsonValue(omit(value, ['ex']));
    routines.push({ id: value.id, position, name: value.name, dayKey: asText(value.dayKey ?? value.day),
      progressionJson: value.progression === undefined ? null : jsonValue(value.progression), detailsJson });
    activeEntities.push({ entityType: 'routine', entityId: value.id });
    fieldPaths.push(`routine/${value.id}`);
    for (const [exercisePosition, exercise] of value.ex.entries()) {
      if (!isObject(exercise)) return 'invalid_routine_exercise';
      routineExercises.push({ routineId: value.id, exerciseId: asId(exercise.id, String(exercisePosition)), position: exercisePosition,
        prescriptionJson: jsonValue(exercise) });
      rowCount++;
    }
  }

  const workoutList = (state.workouts as unknown[] | undefined) ?? [];
  if (workoutList.length > MAX_COLLECTION_ROWS) return 'too_many_workouts';
  const sessionIds = new Set<string>();
  for (const [position, value] of workoutList.entries()) {
    if (!isObject(value) || !isDate(value.d) || !Array.isArray(value.entries)) return 'invalid_workout';
    if (value.entries.length > MAX_SESSION_EXERCISES) return 'too_many_session_exercises';
    const id = asId(value.id, `legacy-${position}-${value.d}-${String(value.start ?? '')}`);
    if (sessionIds.has(id)) return 'duplicate_workout_id';
    sessionIds.add(id);
    const routineId = asText(value.routineId ?? (Array.isArray(value.routineIds) ? value.routineIds[0] : null));
    sessions.push({ id, position, routineId, date: value.d.slice(0, 10), startedAt: asNumber(value.start), completedAt: asNumber(value.end),
      note: asText(value.note), detailsJson: jsonValue(omit(value, ['entries'])) });
    activeEntities.push({ entityType: 'session', entityId: id });
    fieldPaths.push(`session/${id}`);
    let setCount = 0;
    for (const [exercisePosition, entry] of value.entries.entries()) {
      if (!isObject(entry) || !Array.isArray(entry.sets)) return 'invalid_session_exercise';
      const exerciseId = asId(entry.id, String(exercisePosition));
      sessionExercises.push({ sessionId: id, position: exercisePosition, exerciseId, name: asText(entry.name), note: asText(entry.note),
        detailsJson: jsonValue(omit(entry, ['sets'])) });
      rowCount++;
      for (const [setPosition, set] of entry.sets.entries()) {
        if (!isObject(set)) return 'invalid_session_set';
        setCount++;
        sessionSets.push({ sessionId: id, exercisePosition, position: setPosition, type: asText(set.type), reps: asNumber(set.r), load: asNumber(set.w),
          duration: asNumber(set.sec), distance: asNumber(set.distance), speed: asNumber(set.speed), effort: asNumber(set.rpe ?? set.rir),
          rest: asNumber(set.rest), completed: set.done === true ? 1 : 0, detailsJson: jsonValue(set) });
      }
    }
    if (setCount > MAX_SESSION_SETS) return 'too_many_session_sets';
    rowCount += setCount;
  }

  const bodyweightList = (state.bodyweight as unknown[] | undefined) ?? [];
  if (bodyweightList.length > MAX_COLLECTION_ROWS) return 'too_many_bodyweight_entries';
  const bodyweightIds = new Set<string>();
  for (const [position, value] of bodyweightList.entries()) {
    if (!isObject(value) || !isDate(value.d) || asNumber(value.w) === null) return 'invalid_bodyweight';
    const id = `${value.d}|${String(value.t ?? '')}`;
    if (bodyweightIds.has(id)) return 'duplicate_bodyweight_entry';
    bodyweightIds.add(id);
    bodyweight.push({ id, position, date: value.d.slice(0, 10), weight: asNumber(value.w)!,
      unit: state.unit === 'kg' || state.unit === 'lb' ? state.unit : null, detailsJson: jsonValue(value) });
    activeEntities.push({ entityType: 'bodyweight', entityId: id });
    fieldPaths.push(`bodyweight/${id}`);
    rowCount++;
  }

  const measurementList = (state.measurements as unknown[] | undefined) ?? [];
  if (measurementList.length > MAX_COLLECTION_ROWS) return 'too_many_measurements';
  const measurementIds = new Set<string>();
  for (const [position, value] of measurementList.entries()) {
    if (!isObject(value) || !isDate(value.d)) return 'invalid_measurement';
    const id = asId(value.id, `${value.d}|${String(value.t ?? '')}`);
    if (measurementIds.has(id)) return 'duplicate_measurement_id';
    measurementIds.add(id);
    measurements.push({ id, position, date: value.d.slice(0, 10), detailsJson: jsonValue(value) });
    activeEntities.push({ entityType: 'measurement', entityId: id });
    fieldPaths.push(`measurement/${id}`);
    rowCount++;
  }

  const customList = (state.customEx as unknown[] | undefined) ?? [];
  if (customList.length > MAX_COLLECTION_ROWS) return 'too_many_custom_exercises';
  for (const [position, value] of customList.entries()) {
    if (!isObject(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string') return 'invalid_custom_exercise';
    customExercises.push({ id: value.id, position, name: value.name, muscle: asText(value.muscle ?? value.muscleGroup), equipment: asText(value.equipment), detailsJson: jsonValue(value) });
    activeEntities.push({ entityType: 'custom-exercise', entityId: value.id });
    fieldPaths.push(`custom-exercise/${value.id}`);
    rowCount++;
  }

  const favouriteList = (state.favEx as unknown[] | undefined) ?? [];
  if (favouriteList.length > MAX_COLLECTION_ROWS) return 'too_many_favourites';
  for (const [position, value] of favouriteList.entries()) {
    if (typeof value !== 'string' || !value) return 'invalid_favourite';
    favourites.push({ id: value, position });
    activeEntities.push({ entityType: 'favourite', entityId: value });
    fieldPaths.push(`favourite/${value}`);
    rowCount++;
  }

  for (const [key, target, kind] of [
    ['equipProfiles', equipmentProfiles, 'equipment-profile'],
    ['gymCards', gymCards, 'gym-card'],
  ] as const) {
    const values = (state[key] as unknown[] | undefined) ?? [];
    if (values.length > MAX_COLLECTION_ROWS) return `too_many_${key}`;
    for (const [position, value] of values.entries()) {
      if (!isObject(value) || typeof value.id !== 'string' || !value.id) return `invalid_${key}`;
      target.push({ id: value.id, position, detailsJson: jsonValue(value) });
      activeEntities.push({ entityType: kind, entityId: value.id });
      fieldPaths.push(`${kind}/${value.id}`);
      rowCount++;
    }
  }

  const noteMap = (state.exNotes as JsonObject | undefined) ?? {};
  if (Object.keys(noteMap).length > MAX_COLLECTION_ROWS) return 'too_many_exercise_notes';
  for (const [id, note] of Object.entries(noteMap)) {
    if (typeof note !== 'string') return 'invalid_exercise_note';
    exerciseNotes.push({ id, note });
    activeEntities.push({ entityType: 'exercise-note', entityId: id });
    fieldPaths.push(`exercise-note/${id}`);
    rowCount++;
  }

  const weightMap = (state.exWeights as JsonObject | undefined) ?? {};
  if (Object.keys(weightMap).length > MAX_COLLECTION_ROWS) return 'too_many_exercise_weights';
  for (const [id, weight] of Object.entries(weightMap)) {
    const value = isObject(weight) ? asNumber(weight.w) : asNumber(weight);
    if (value === null) return 'invalid_exercise_weight';
    exerciseWeights.push({ id, weight: value, date: isObject(weight) ? asText(weight.d) : null, detailsJson: jsonValue(weight) });
    activeEntities.push({ entityType: 'exercise-weight', entityId: id });
    fieldPaths.push(`exercise-weight/${id}`);
    rowCount++;
  }

  rowCount += fields.length + routines.length + sessions.length;
  if (rowCount > MAX_COLLECTION_ROWS * 2) return 'too_many_normalized_rows';
  return {
    state, fields, presence, routines, routineExercises, sessions, sessionExercises, sessionSets, bodyweight, measurements,
    customExercises, favourites, equipmentProfiles, gymCards, exerciseNotes, exerciseWeights, fieldPaths, activeEntities,
  };
};

const entityIndex = (state: JsonObject | null, key: CollectionKey): Set<string> => {
  const values = state?.[key];
  if (!Array.isArray(values)) return new Set();
  return new Set(values.flatMap((value, index) => {
    if (key === 'favEx') return typeof value === 'string' ? [value] : [];
    if (!isObject(value)) return [];
    if (key === 'bodyweight') return [`${String(value.d ?? '')}|${String(value.t ?? '')}`];
    if (key === 'measurements') return [asId(value.id, `${String(value.d ?? '')}|${String(value.t ?? '')}`)];
    if (key === 'workouts') return [typeof value.id === 'string' ? value.id : `legacy-${index}-${String(value.d ?? '')}-${String(value.start ?? '')}`];
    return typeof value.id === 'string' ? [value.id] : [`legacy-${index}`];
  }));
};

export const removedEntities = (previous: JsonObject | null, next: JsonObject): Tombstone[] => {
  const result: Tombstone[] = [];
  const mapping: Array<[CollectionKey, string]> = [
    ['routines', 'routine'], ['workouts', 'session'], ['bodyweight', 'bodyweight'], ['measurements', 'measurement'],
    ['customEx', 'custom-exercise'], ['favEx', 'favourite'], ['equipProfiles', 'equipment-profile'], ['gymCards', 'gym-card'],
  ];
  for (const [key, entityType] of mapping) {
    const oldIds = entityIndex(previous, key);
    const newIds = own(next, key) ? entityIndex(next, key) : oldIds;
    for (const id of oldIds) if (!newIds.has(id)) result.push({ entityType, entityId: id });
  }
  for (const key of ['exNotes', 'exWeights'] as const) {
    const oldMap = isObject(previous?.[key]) ? previous[key] : {};
    const newMap = isObject(next[key]) ? next[key] : own(next, key) ? {} : oldMap;
    for (const id of Object.keys(oldMap)) if (!own(newMap, id)) result.push({ entityType: key === 'exNotes' ? 'exercise-note' : 'exercise-weight', entityId: id });
  }
  return result;
};

export const mergeAbsentFields = (current: JsonObject | null, incoming: JsonObject): JsonObject => {
  const next = { ...(current ?? {}), ...incoming };
  for (const key of LOCAL_FIELDS) delete next[key];
  return next;
};
