import { readGymState, writeGymState, MAX_DOCUMENT_BYTES } from '../db/radian/state';
import { hasMcpScope, MCP_WRITE_SCOPE } from '../mcpAuth';
import type { McpAuthenticatedRequest } from '../mcpAuth';
import { requestFingerprint } from '../mcpReceipts';
import { convertStateUnit, isObject, rows, stampMcpChange, stampMcpRestore } from './mcp-stamp';

export const tools = [
  { name: 'get_profile', title: 'Leer perfil de Radian', description: 'Lee los ajustes de entrenamiento de la cuenta autorizada.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_routines', title: 'Listar rutinas', description: 'Devuelve las rutinas y sus prescripciones guardadas.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_workouts', title: 'Listar sesiones', description: 'Devuelve sesiones completadas recientes.', inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'exercise_history', title: 'Consultar historial de ejercicio', description: 'Busca series registradas por nombre o ID de ejercicio.', inputSchema: { type: 'object', properties: { exercise: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, required: ['exercise'], additionalProperties: false } },
  { name: 'get_bodyweight', title: 'Consultar peso y medidas', description: 'Lee las mediciones corporales de la cuenta autorizada.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_change_history', title: 'Consultar cambios del MCP', description: 'Lista las últimas operaciones MCP aplicadas sin devolver datos de entrenamiento.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_revisions', title: 'Listar revisiones recuperables', description: 'Lista las revisiones normalizadas de la cuenta disponibles durante 30 días.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'restore_revision', title: 'Restaurar revisión', description: 'Restaura una revisión recuperable si la cuenta no ha cambiado desde la revisión base indicada.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, revisionId: { type: 'string', minLength: 1, maxLength: 128 }, idempotencyKey: { type: 'string', minLength: 1, maxLength: 94, pattern: '^[A-Za-z0-9_-]+$' } }, required: ['baseRev', 'baseWid', 'revisionId'], additionalProperties: false } },
  { name: 'update_profile', title: 'Actualizar ajustes del perfil', description: 'Actualiza campos explícitos del perfil con revisión base obligatoria.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, profile: { type: 'object' } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'profile'], additionalProperties: false } },
  { name: 'record_workout', title: 'Registrar sesión', description: 'Añade una sesión completada y validada a la cuenta autorizada.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, workout: { type: 'object' } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'workout'], additionalProperties: false } },
  { name: 'add_measurement', title: 'Añadir medición', description: 'Añade una medición corporal con revisión base obligatoria.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, entry: { type: 'object' } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'entry'], additionalProperties: false } },
  { name: 'preview_replace_training_plan', title: 'Previsualizar sustitución de rutinas', description: 'Previsualiza la sustitución completa; no cambia datos hasta confirmar la propuesta.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, routines: { type: 'array' } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'routines'], additionalProperties: false } },
  { name: 'preview_delete_workout', title: 'Previsualizar borrado de sesión', description: 'Muestra el efecto y crea una propuesta temporal; no cambia los datos.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, workoutId: { type: 'string', minLength: 1 } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'workoutId'], additionalProperties: false } },
  { name: 'preview_delete_measurement', title: 'Previsualizar borrado de medición', description: 'Muestra el efecto y crea una propuesta temporal; no cambia los datos.', inputSchema: { type: 'object', properties: { baseRev: { type: 'integer', minimum: 0 }, baseWid: { type: ['string', 'null'] }, idempotencyKey: { type: 'string', minLength: 1 }, measurementId: { type: 'string', minLength: 1 } }, required: ['baseRev', 'baseWid', 'idempotencyKey', 'measurementId'], additionalProperties: false } },
  { name: 'apply_change', title: 'Confirmar cambio MCP', description: 'Aplica una propuesta explícitamente confirmada si sigue vigente y no ha cambiado la revisión base.', inputSchema: { type: 'object', properties: { changeId: { type: 'string', minLength: 1 }, confirm: { type: 'boolean' } }, required: ['changeId', 'confirm'], additionalProperties: false } },
] as const;

export const readNames = new Set(['get_profile', 'list_routines', 'list_workouts', 'exercise_history', 'get_bodyweight', 'get_change_history', 'list_revisions']);
export const writeNames = new Set(['update_profile', 'record_workout', 'add_measurement', 'preview_replace_training_plan', 'preview_delete_workout', 'preview_delete_measurement', 'apply_change', 'restore_revision']);

const ownKeys = (value: Record<string, unknown>, allowed: string[]): boolean => Object.keys(value).every(key => allowed.includes(key));
const shortText = (value: unknown, max = 100) => typeof value === 'string' && value.length > 0 && value.length <= max;
const day = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T12:00:00`));
const base = (args: Record<string, unknown>) => Number.isSafeInteger(args.baseRev) && (args.baseRev as number) >= 0
  && Object.hasOwn(args, 'baseWid') && (args.baseWid === null || shortText(args.baseWid, 128));
const stateObject = (snapshot: Awaited<ReturnType<typeof readGymState>>) => snapshot.state ?? {};

export const validateArguments = (name: string, args: Record<string, unknown>) => {
  const definition = tools.find(tool => tool.name === name);
  if (!definition) throw new Error('La herramienta solicitada no está disponible.');
  const schema = definition.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  const allowed = Object.keys(schema.properties ?? {});
  if (!ownKeys(args, allowed) || (schema.required ?? []).some(key => !(key in args))) throw new Error('Los argumentos de la herramienta no son válidos.');
};

export const readTool = async (auth: McpAuthenticatedRequest, name: string, args: Record<string, unknown>) => {
  const snapshot = await readGymState(auth.database, auth.userId);
  const state = stateObject(snapshot);
  if (name === 'get_profile') {
    const profile = Object.fromEntries(['unit', 'lang', 'theme', 'body', 'targetW', 'langAuto', 'experience'].filter(key => key in state).map(key => [key, state[key]]));
    return { profile, rev: snapshot.rev, wid: snapshot.wid };
  }
  if (name === 'list_routines') return { rev: snapshot.rev, wid: snapshot.wid, routines: Array.isArray(state.routines) ? state.routines : [] };
  if (name === 'list_workouts') {
    const limit = args.limit === undefined ? 20 : args.limit;
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 50) throw new Error('limit debe ser un entero entre 1 y 50.');
    const workouts = Array.isArray(state.workouts) ? state.workouts : [];
    return { rev: snapshot.rev, wid: snapshot.wid, workouts: workouts.slice(-Number(limit)).reverse() };
  }
  if (name === 'exercise_history') {
    if (!shortText(args.exercise, 120)) throw new Error('exercise es obligatorio.');
    const limit = args.limit === undefined ? 50 : args.limit;
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new Error('limit no es válido.');
    const query = String(args.exercise).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const matches = rows(state.workouts).flatMap(workout => rows(workout.entries)
      .filter(entry => `${entry.id || ''} ${entry.name || ''}`.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().includes(query))
      .map(entry => ({ d: workout.d ?? workout.date ?? null, workoutId: workout.id ?? null, exercise: entry })))
      .slice(-Number(limit)).reverse();
    return { rev: snapshot.rev, wid: snapshot.wid, exercise: args.exercise, matches };
  }
  if (name === 'get_bodyweight') return { rev: snapshot.rev, wid: snapshot.wid, bodyweight: state.bodyweight ?? [], measurements: state.measurements ?? [] };
  if (name === 'list_revisions') {
    const now = new Date().toISOString();
    const revisions = await auth.database.prepare(`SELECT revision_id AS id, source, created_at AS createdAt,
        expires_at AS expiresAt, restored_at AS restoredAt
      FROM gym_mcp_revisions
      WHERE account_id = ? AND revision < ? AND expires_at > ?
      ORDER BY revision DESC`)
      .bind(auth.userId, snapshot.rev, now)
      .all<{ id: string; source: 'pwa' | 'mcp'; createdAt: string; expiresAt: string; restoredAt: string | null }>();
    return { revisions: revisions.results };
  }
  const auditRows = await auth.database.prepare(
    'SELECT tool_name AS tool, action, outcome, summary_json AS summary, created_at AS createdAt FROM gym_mcp_audit WHERE account_id = ? ORDER BY created_at DESC LIMIT 100',
  ).bind(auth.userId).all<{ tool: string; action: string; outcome: string; summary: string; createdAt: string }>();
  return { entries: auditRows.results.map(row => ({ ...row, summary: JSON.parse(row.summary) })), limit: 100 };
};

export const previewChange = async (auth: McpAuthenticatedRequest, name: string, args: Record<string, unknown>) => {
  if (!hasMcpScope(auth.scope, MCP_WRITE_SCOPE)) return { error: 'insufficient_scope', requiredScope: MCP_WRITE_SCOPE, tool: name };
  if (!base(args)) throw new Error('baseRev y baseWid no son válidos.');
  if (!shortText(args.idempotencyKey, 100) || !/^[A-Za-z0-9_-]+$/.test(String(args.idempotencyKey))) throw new Error('idempotencyKey es obligatorio y debe ser válido.');
  const operationId = `preview-${args.idempotencyKey}`;
  const operationArgs = Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'idempotencyKey'));
  const fingerprint = await requestFingerprint({ name, args: operationArgs });
  const readOperation = () => auth.database.prepare(
    'SELECT fingerprint, result_json AS resultJson FROM gym_mcp_operations WHERE account_id = ? AND client_id = ? AND operation_id = ?',
  ).bind(auth.userId, auth.clientId, operationId).first<{ fingerprint: string; resultJson: string }>();
  const prior = await readOperation();
  if (prior) {
    if (prior.fingerprint !== fingerprint) return { error: 'idempotency_key_reused' };
    return { ...(JSON.parse(prior.resultJson) as Record<string, unknown>), replayed: true };
  }
  const snapshot = await readGymState(auth.database, auth.userId);
  if (snapshot.rev !== args.baseRev || snapshot.wid !== args.baseWid) return { error: 'conflict', rev: snapshot.rev, wid: snapshot.wid };
  const state = stateObject(snapshot);
  let kind: string;
  let payload: Record<string, unknown>;
  let preview: Record<string, unknown>;
  if (name === 'preview_replace_training_plan') {
    if (!Array.isArray(args.routines) || args.routines.length > 200 || new TextEncoder().encode(JSON.stringify(args.routines)).byteLength > 850_000) throw new Error('routines no es válido.');
    kind = 'replace_training_plan';
    payload = { kind, routines: args.routines };
    preview = { kind, currentRoutineCount: Array.isArray(state.routines) ? state.routines.length : 0, nextRoutineCount: args.routines.length };
  } else {
    const idKey = name === 'preview_delete_workout' ? 'workoutId' : 'measurementId';
    if (!shortText(args[idKey], 128)) throw new Error(`${idKey} no es válido.`);
    const collection = name === 'preview_delete_workout' ? 'workouts' : 'measurements';
    const items = Array.isArray(state[collection]) ? state[collection] as Array<Record<string, unknown>> : [];
    const target = items.find(row => row?.id === args[idKey]);
    if (!target) return { error: 'change_unavailable' };
    kind = name === 'preview_delete_workout' ? 'delete_workout' : 'delete_measurement';
    payload = { kind, [idKey]: args[idKey] };
    preview = { kind, id: args[idKey], date: target.d ?? null };
  }
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60_000).toISOString();
  const changeId = crypto.randomUUID();
  preview = { ...preview, baseRev: snapshot.rev, baseWid: snapshot.wid };
  const proposalResult = { changeId, expiresAt, preview, requiresConfirmation: true };
  try {
    await auth.database.batch([
      auth.database.prepare(`INSERT INTO gym_mcp_pending_changes
      (account_id, client_id, change_id, kind, payload_json, preview_json, base_revision, base_write_id, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(auth.userId, auth.clientId, changeId, kind, JSON.stringify(payload), JSON.stringify(preview), snapshot.rev, snapshot.wid, now.toISOString(), expiresAt),
      auth.database.prepare(`INSERT INTO gym_mcp_operations
        (account_id, operation_id, client_id, fingerprint, revision, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(auth.userId, operationId, auth.clientId, fingerprint, snapshot.rev, JSON.stringify(proposalResult), now.toISOString()),
      auth.database.prepare(`INSERT INTO gym_mcp_audit
      (event_id, account_id, client_id, tool_name, action, outcome, summary_json, created_at)
      VALUES (?, ?, ?, ?, 'preview', 'created', ?, ?)`)
        .bind(crypto.randomUUID(), auth.userId, auth.clientId, name, JSON.stringify({ kind, preview, changeId }), now.toISOString()),
    ]);
    return proposalResult;
  } catch (caught) {
    const raced = await readOperation();
    if (raced?.fingerprint === fingerprint) return { ...(JSON.parse(raced.resultJson) as Record<string, unknown>), replayed: true };
    throw caught;
  }
};

export const applyPreview = async (auth: McpAuthenticatedRequest, args: Record<string, unknown>) => {
  if (!hasMcpScope(auth.scope, MCP_WRITE_SCOPE)) return { error: 'insufficient_scope', requiredScope: MCP_WRITE_SCOPE, tool: 'apply_change' };
  if (!shortText(args.changeId, 100) || typeof args.confirm !== 'boolean') throw new Error('changeId y confirm no son válidos.');
  if (!args.confirm) return { error: 'confirmation_required' };
  const operationId = `apply-${args.changeId}`;
  const fingerprint = await requestFingerprint({ name: 'apply_change', changeId: args.changeId, confirm: true });
  const readOperation = () => auth.database.prepare(
    'SELECT fingerprint, result_json AS resultJson FROM gym_mcp_operations WHERE account_id = ? AND client_id = ? AND operation_id = ?',
  ).bind(auth.userId, auth.clientId, operationId).first<{ fingerprint: string; resultJson: string }>();
  const prior = await readOperation();
  if (prior) {
    if (prior.fingerprint !== fingerprint) return { error: 'idempotency_key_reused' };
    return { ...(JSON.parse(prior.resultJson) as Record<string, unknown>), replayed: true };
  }
  const change = await auth.database.prepare(`SELECT kind, payload_json AS payloadJson, base_revision AS baseRev,
    base_write_id AS baseWid, expires_at AS expiresAt, used_at AS usedAt FROM gym_mcp_pending_changes
    WHERE account_id = ? AND client_id = ? AND change_id = ?`)
    .bind(auth.userId, auth.clientId, args.changeId).first<{ kind: string; payloadJson: string; baseRev: number; baseWid: string | null; expiresAt: string; usedAt: string | null }>();
  if (!change || change.usedAt || change.expiresAt <= new Date().toISOString()) return { error: 'change_unavailable' };
  const snapshot = await readGymState(auth.database, auth.userId);
  if (snapshot.rev !== change.baseRev || snapshot.wid !== change.baseWid) return { error: 'conflict', rev: snapshot.rev, wid: snapshot.wid };
  const payload = JSON.parse(change.payloadJson) as Record<string, unknown>;
  const state = { ...stateObject(snapshot) };
  if (change.kind === 'delete_workout') {
    state.workouts = (Array.isArray(state.workouts) ? state.workouts : []).filter(row => !isObject(row) || row.id !== payload.workoutId);
  } else if (change.kind === 'delete_measurement') {
    state.measurements = (Array.isArray(state.measurements) ? state.measurements : []).filter(row => !isObject(row) || row.id !== payload.measurementId);
  } else if (change.kind === 'replace_training_plan' && Array.isArray(payload.routines)) {
    state.routines = payload.routines;
  } else return { error: 'change_unavailable' };
  stampMcpChange(stateObject(snapshot), state);
  const summary = { kind: change.kind, changeId: args.changeId };
  const written = await writeGymState(auth.database, auth.userId, {
    state, baseRev: snapshot.rev, baseWid: snapshot.wid,
    mcp: { operationId, clientId: auth.clientId, tokenHash: auth.tokenHash, fingerprint, toolName: 'apply_change',
      result: { rev: snapshot.rev + 1, wid: 'pending', summary }, summary, eventId: crypto.randomUUID(), pendingChangeId: String(args.changeId) },
  });
  if (written.ok === false && 'conflict' in written) {
    const raced = await readOperation();
    if (raced?.fingerprint === fingerprint) return { ...(JSON.parse(raced.resultJson) as Record<string, unknown>), replayed: true };
    return { error: 'conflict', rev: written.conflict.rev, wid: written.conflict.wid };
  }
  if (!written.ok) return { error: written.error };
  const saved = await readOperation();
  return saved ? { ...(JSON.parse(saved.resultJson) as Record<string, unknown>), replayed: written.replayed }
    : { rev: written.rev, wid: written.wid, summary, replayed: written.replayed };
};

export const writeTool = async (auth: McpAuthenticatedRequest, name: string, args: Record<string, unknown>) => {
  if (!hasMcpScope(auth.scope, MCP_WRITE_SCOPE)) return { error: 'insufficient_scope', requiredScope: MCP_WRITE_SCOPE, tool: name };
  if (!base(args)) throw new Error('baseRev y baseWid no son válidos.');
  const operationId = `write-${args.idempotencyKey as string}`;
  if (!shortText(operationId, 100) || !/^[A-Za-z0-9_-]+$/.test(operationId)) throw new Error('idempotencyKey es obligatorio y debe ser válido.');
  const operationArgs = Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'idempotencyKey'));
  const fingerprint = await requestFingerprint({ name, args: operationArgs });
  const replay = async () => auth.database.prepare(
    'SELECT fingerprint, result_json AS resultJson FROM gym_mcp_operations WHERE account_id = ? AND client_id = ? AND operation_id = ?',
  ).bind(auth.userId, auth.clientId, operationId).first<{ fingerprint: string; resultJson: string }>();
  const prior = await replay();
  if (prior) {
    if (prior.fingerprint !== fingerprint) return { error: 'idempotency_key_reused' };
    return { ...(JSON.parse(prior.resultJson) as Record<string, unknown>), replayed: true };
  }

  const snapshot = await readGymState(auth.database, auth.userId);
  if (snapshot.rev !== args.baseRev || (args.baseWid !== undefined && (snapshot.wid ?? null) !== (args.baseWid ?? null))) {
    return { error: 'conflict', rev: snapshot.rev, wid: snapshot.wid };
  }
  const previousState = stateObject(snapshot);
  let state = { ...previousState };
  let stampBaseline = previousState;
  let unitChanged = false;
  const summary: Record<string, unknown> = { kind: name };
  if (name === 'update_profile') {
    const profile = args.profile;
    if (!isObject(profile) || !ownKeys(profile, ['unit', 'lang', 'theme', 'body', 'targetW']) || !Object.keys(profile).length) throw new Error('profile no es válido.');
    if ('unit' in profile && profile.unit !== 'kg' && profile.unit !== 'lb') throw new Error('unit no es válido.');
    for (const key of ['lang', 'theme', 'body']) if (key in profile && !shortText(profile[key], 40)) throw new Error(`${key} no es válido.`);
    if ('targetW' in profile && profile.targetW !== null && (typeof profile.targetW !== 'number' || !Number.isFinite(profile.targetW) || profile.targetW < 0 || profile.targetW > 1000)) throw new Error('targetW no es válido.');
    const currentUnit = state.unit === 'lb' ? 'lb' : 'kg';
    const nextUnit = profile.unit === 'lb' || profile.unit === 'kg' ? profile.unit : currentUnit;
    unitChanged = nextUnit !== currentUnit;
    if (unitChanged) {
      stampBaseline = convertStateUnit(previousState, nextUnit);
      state = convertStateUnit(state, nextUnit);
    }
    Object.assign(state, profile);
    summary.fields = Object.keys(profile);
  } else if (name === 'record_workout') {
    if (!isObject(args.workout) || !day(args.workout.d ?? args.workout.date) || !Array.isArray(args.workout.entries) || args.workout.entries.length > 200) throw new Error('workout no es válido.');
    const id = `mcp-${operationId}`;
    state.workouts = [...(Array.isArray(state.workouts) ? state.workouts : []), { ...args.workout, d: args.workout.d ?? args.workout.date, id }];
    summary.workoutId = id;
  } else {
    if (!isObject(args.entry) || !day(args.entry.d ?? args.entry.date)) throw new Error('entry no es válido.');
    const id = `mcp-${operationId}`;
    state.measurements = [...(Array.isArray(state.measurements) ? state.measurements : []), { ...args.entry, d: args.entry.d ?? args.entry.date, id }];
    summary.measurementId = id;
  }
  const stamp = stampMcpChange(stampBaseline, state);
  if (unitChanged) state.unitSet = { at: stamp, convert: true };
  if (new TextEncoder().encode(JSON.stringify(state)).byteLength > MAX_DOCUMENT_BYTES) throw new Error('El documento supera el tamaño permitido.');
  const nextRev = snapshot.rev + 1;
  const resultValue = { rev: nextRev, wid: 'pending', summary };
  const written = await writeGymState(auth.database, auth.userId, {
    state,
    baseRev: snapshot.rev,
    baseWid: snapshot.wid,
    mcp: { operationId, clientId: auth.clientId, tokenHash: auth.tokenHash, fingerprint, toolName: name, result: resultValue, summary,
      eventId: crypto.randomUUID() },
  });
  if (written.ok === false && 'conflict' in written) {
    const raced = await replay();
    if (raced?.fingerprint === fingerprint) return { ...(JSON.parse(raced.resultJson) as Record<string, unknown>), replayed: true };
    return { error: 'conflict', rev: written.conflict.rev, wid: written.conflict.wid };
  }
  if (!written.ok) return { error: written.error };
  const saved = await replay();
  if (saved) return { ...(JSON.parse(saved.resultJson) as Record<string, unknown>), replayed: written.replayed };
  return { rev: written.rev, wid: written.wid, summary, replayed: written.replayed };
};

export const restoreRevision = async (auth: McpAuthenticatedRequest, args: Record<string, unknown>) => {
  if (!hasMcpScope(auth.scope, MCP_WRITE_SCOPE)) return { error: 'insufficient_scope', requiredScope: MCP_WRITE_SCOPE, tool: 'restore_revision' };
  if (!base(args)) throw new Error('baseRev y baseWid no son válidos.');
  if (!shortText(args.revisionId, 128)) throw new Error('revisionId no es válido.');
  if (args.idempotencyKey !== undefined && (typeof args.idempotencyKey !== 'string' || !shortText(args.idempotencyKey, 94)
    || !/^[A-Za-z0-9_-]+$/.test(args.idempotencyKey))) throw new Error('idempotencyKey no es válido.');

  const operationArgs = { baseRev: args.baseRev, baseWid: args.baseWid, revisionId: args.revisionId };
  const fingerprint = await requestFingerprint({ name: 'restore_revision', args: operationArgs });
  const operationId = typeof args.idempotencyKey === 'string' ? `write-${args.idempotencyKey}` : `restore-${fingerprint}`;
  const readOperation = () => auth.database.prepare(
    'SELECT fingerprint, result_json AS resultJson FROM gym_mcp_operations WHERE account_id = ? AND client_id = ? AND operation_id = ?',
  ).bind(auth.userId, auth.clientId, operationId).first<{ fingerprint: string; resultJson: string }>();
  const prior = await readOperation();
  if (prior) {
    if (prior.fingerprint !== fingerprint) return { error: 'idempotency_key_reused' };
    return { ...(JSON.parse(prior.resultJson) as Record<string, unknown>), replayed: true };
  }

  const current = await readGymState(auth.database, auth.userId);
  if (current.rev !== args.baseRev || current.wid !== args.baseWid) return { error: 'conflict', rev: current.rev, wid: current.wid };
  const now = new Date().toISOString();
  const stored = await auth.database.prepare(`SELECT state_json AS stateJson FROM gym_mcp_revisions
    WHERE account_id = ? AND revision_id = ? AND revision < ? AND expires_at > ?`)
    .bind(auth.userId, args.revisionId, current.rev, now).first<{ stateJson: string }>();
  if (!stored) return { error: 'revision_unavailable' };
  let restoredState: unknown;
  try { restoredState = JSON.parse(stored.stateJson); }
  catch { return { error: 'revision_unavailable' }; }
  if (!isObject(restoredState)) return { error: 'revision_unavailable' };
  stampMcpRestore(stateObject(current), restoredState);

  const summary = { kind: 'restore_revision', restoredFromRevisionId: args.revisionId };
  const written = await writeGymState(auth.database, auth.userId, {
    state: restoredState,
    replaceDocument: true,
    baseRev: current.rev,
    baseWid: current.wid,
    mcp: {
      operationId,
      clientId: auth.clientId,
      tokenHash: auth.tokenHash,
      fingerprint,
      toolName: 'restore_revision',
      result: { rev: current.rev + 1, wid: 'pending', updatedAt: now, revisionId: 'pending', summary },
      summary,
      eventId: crypto.randomUUID(),
      restoreRevisionId: args.revisionId as string,
    },
  });
  if (written.ok === false && 'conflict' in written) {
    const raced = await readOperation();
    if (raced?.fingerprint === fingerprint) return { ...(JSON.parse(raced.resultJson) as Record<string, unknown>), replayed: true };
    return { error: 'conflict', rev: written.conflict.rev, wid: written.conflict.wid };
  }
  if (!written.ok) return { error: written.error };
  const saved = await readOperation();
  return saved ? { ...(JSON.parse(saved.resultJson) as Record<string, unknown>), replayed: written.replayed }
    : { rev: written.rev, wid: written.wid, updatedAt: now, revisionId: written.wid, summary, replayed: written.replayed };
};
