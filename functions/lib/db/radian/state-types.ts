export const MAX_DOCUMENT_BYTES = 900_000;
export const MAX_FIELD_BYTES = 65_536;
export const MAX_COLLECTION_ROWS = 10_000;
export const MAX_ROUTINE_EXERCISES = 200;
export const MAX_SESSION_EXERCISES = 200;
export const MAX_SESSION_SETS = 500;
export const MAX_SYNC_CHANGE_BYTES = MAX_FIELD_BYTES + 1_024;
export const MAX_SYNC_BATCH_BYTES = 256_000;
export const MAX_SYNC_BATCH_CHANGES = 100;

export const ARRAY_FIELDS = ['routines', 'workouts', 'bodyweight', 'measurements', 'customEx', 'favEx', 'equipProfiles', 'gymCards'] as const;
export const MAP_FIELDS = ['exNotes', 'exWeights'] as const;
export const LOCAL_FIELDS = new Set(['active', '_rev', '_wid', '_wids']);

export type JsonObject = Record<string, unknown>;
export type CollectionKey = typeof ARRAY_FIELDS[number] | typeof MAP_FIELDS[number];

export interface RevisionRow {
  revision: number;
  writeId: string | null;
  updatedAt: string | null;
  source: 'pwa' | 'mcp';
}

export interface ReceiptRow {
  fingerprint: string;
  revision: number;
  writeId: string;
}

export interface Tombstone {
  entityType: string;
  entityId: string;
}

export interface GymStateSnapshot {
  state: JsonObject | null;
  rev: number;
  wid: string | null;
  updatedAt: string | null;
  source: 'pwa' | 'mcp';
}

export type GymSyncChange =
  | { kind: 'field'; key: string; value: unknown }
  | { kind: 'field'; key: string; deleted: true }
  | { kind: 'collection'; key: CollectionKey; present: boolean }
  | { kind: 'entity'; collection: typeof ARRAY_FIELDS[number]; id: string; position: number; value: unknown }
  | { kind: 'entity'; collection: typeof ARRAY_FIELDS[number]; id: string; deleted: true }
  | { kind: 'map'; map: typeof MAP_FIELDS[number]; key: string; value: unknown }
  | { kind: 'map'; map: typeof MAP_FIELDS[number]; key: string; deleted: true };

export interface WriteGymStateOptions {
  state: unknown;
  baseRev?: number | null;
  baseWid?: string | null;
  replaceDocument?: boolean;
  allowLarge?: boolean;
  operationId?: string;
  changeFingerprint?: string;
  changes?: GymSyncChange[];
  mcp?: {
    operationId: string;
    clientId: string;
    fingerprint: string;
    toolName: string;
    result: Record<string, unknown>;
    summary: Record<string, unknown>;
    eventId: string;
    tokenHash?: string;
    pendingChangeId?: string;
    restoreRevisionId?: string;
  };
}

export interface WriteGymChangesOptions {
  baseRev: number;
  baseWid: string | null;
  operationId: string;
  changes: GymSyncChange[];
}

export type WriteGymStateResult =
  | { ok: true; rev: number; wid: string; replayed: boolean }
  | { ok: false; error: string }
  | { ok: false; conflict: GymStateSnapshot };

export interface EncodedState {
  state: JsonObject;
  fields: Array<{ key: string; json: string }>;
  presence: Array<{ key: CollectionKey; present: number }>;
  routines: Array<{ id: string; position: number; name: string; dayKey: string | null; progressionJson: string | null; detailsJson: string }>;
  routineExercises: Array<{ routineId: string; exerciseId: string; position: number; prescriptionJson: string }>;
  sessions: Array<{ id: string; position: number; routineId: string | null; date: string; startedAt: number | null; completedAt: number | null; note: string | null; detailsJson: string }>;
  sessionExercises: Array<{ sessionId: string; position: number; exerciseId: string; name: string | null; note: string | null; detailsJson: string }>;
  sessionSets: Array<{ sessionId: string; exercisePosition: number; position: number; type: string | null; reps: number | null; load: number | null; duration: number | null; distance: number | null; speed: number | null; effort: number | null; rest: number | null; completed: number; detailsJson: string }>;
  bodyweight: Array<{ id: string; position: number; date: string; weight: number; unit: string | null; detailsJson: string }>;
  measurements: Array<{ id: string; position: number; date: string; detailsJson: string }>;
  customExercises: Array<{ id: string; position: number; name: string; muscle: string | null; equipment: string | null; detailsJson: string }>;
  favourites: Array<{ id: string; position: number }>;
  equipmentProfiles: Array<{ id: string; position: number; detailsJson: string }>;
  gymCards: Array<{ id: string; position: number; detailsJson: string }>;
  exerciseNotes: Array<{ id: string; note: string }>;
  exerciseWeights: Array<{ id: string; weight: number; date: string | null; detailsJson: string }>;
  fieldPaths: string[];
  activeEntities: Array<{ entityType: string; entityId: string }>;
}
