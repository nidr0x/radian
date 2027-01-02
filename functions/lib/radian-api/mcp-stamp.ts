import * as syncMerge from '../../../frontend/src/lib/sync-merge.js';
import * as units from '../../../frontend/src/lib/units.js';

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const rows = (value: unknown): Array<Record<string, unknown>> => Array.isArray(value) ? value.filter(isObject) : [];

const stateCollections = ['workouts', 'routines', 'customEx', 'bodyweight', 'measurements', 'equipProfiles', 'gymCards', 'favEx'] as const;

export const stateStamp = (state: Record<string, unknown>): number => {
  let latest = 0;
  const see = (value: unknown) => { latest = Math.max(latest, Math.abs(Number(value) || 0)); };
  see(state._ts);
  if (isObject(state.unitSet)) see(state.unitSet.at);
  see(state.resetAt);
  if (isObject(state.edited)) Object.values(state.edited).forEach(see);
  if (isObject(state.deleted)) for (const value of Object.values(state.deleted)) {
    if (isObject(value)) Object.values(value).forEach(see);
  }
  for (const field of ['workouts', 'routines', 'customEx', 'equipProfiles', 'gymCards']) {
    for (const entry of rows(state[field])) {
      see(entry._ts);
      if (isObject(entry._f)) Object.values(entry._f).forEach(see);
    }
  }
  for (const field of ['bodyweight', 'measurements']) for (const entry of rows(state[field])) see(entry.t);
  for (const field of ['balanceOverrides', 'loadKind', 'plates', 'dbLoad', 'dumbbells', 'dayNotes', 'dayPhotos']) {
    if (isObject(state[field])) for (const value of Object.values(state[field])) if (isObject(value)) see(value._ts);
  }
  return latest;
};

const entityKey = (field: string, entry: Record<string, unknown> | unknown): string | null => {
  if (field === 'favEx') return entry == null ? null : String(entry);
  if (!isObject(entry)) return null;
  if (field === 'bodyweight' || field === 'measurements') {
    const dayKey = entry.d ?? entry.date;
    return dayKey == null ? null : String(dayKey);
  }
  if (field === 'workouts' && entry.id == null) return `${String(entry.d ?? entry.date ?? '')}|${String(entry.start ?? '')}`;
  return entry.id == null ? null : String(entry.id);
};

const entryTime = (field: string, entry: Record<string, unknown>): number => field === 'workouts'
  ? Number(entry._ts) || Number(entry.end) || Number(entry.start) || 0
  : Number(entry._ts) || (field === 'bodyweight' || field === 'measurements' ? Number(entry.t) || 0 : 0);

const entryBody = (entry: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(
  Object.entries(entry).filter(([key]) => !['_ts', '_f', '_u'].includes(key)),
);

const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

const restoreMerge = syncMerge as unknown as {
  keepReset: (previous: Record<string, unknown>, next: Record<string, unknown>) => unknown;
  stampRestore: (next: Record<string, unknown>, others: Record<string, unknown>[], now: number) => unknown;
  stampReplace: (next: Record<string, unknown>, others: Record<string, unknown>[], now: number) => unknown;
};

export const convertStateUnit = (units as unknown as {
  convertStateUnit: (state: Record<string, unknown>, to: 'kg' | 'lb') => Record<string, unknown>;
}).convertStateUnit;

// Match the local sync merge contract: every MCP mutation carries causal edit stamps and
// tombstones, so an older offline outbox cannot reintroduce a removed entity on its next merge.
export const stampMcpChange = (previous: Record<string, unknown>, next: Record<string, unknown>): number => {
  const now = Math.max(Date.now(), stateStamp(previous) + 1, stateStamp(next) + 1);
  const indexed = (state: Record<string, unknown>, field: string): Map<string, Record<string, unknown>> => new Map(
    rows(state[field]).map(entry => [entityKey(field, entry), entry] as const).filter((item): item is readonly [string, Record<string, unknown>] => item[0] !== null),
  );

  for (const field of ['workouts', 'routines', 'customEx', 'equipProfiles', 'gymCards']) {
    const before = indexed(previous, field);
    for (const entry of rows(next[field])) {
      const key = entityKey(field, entry);
      if (key === null) continue;
      const old = before.get(key);
      if (!old || !sameJson(entryBody(old), entryBody(entry))) {
        entry._ts = now;
        if (old) {
          const fields = isObject(old._f) ? { ...old._f } : {};
          for (const name of new Set([...Object.keys(entryBody(old)), ...Object.keys(entryBody(entry))])) {
            const oldBody = entryBody(old), newBody = entryBody(entry);
            if ((name in oldBody) !== (name in newBody) || !sameJson(oldBody[name], newBody[name])) fields[name] = now;
          }
          if (Object.keys(fields).length) entry._f = fields;
          else delete entry._f;
        }
      }
    }
  }
  for (const field of ['bodyweight', 'measurements']) {
    const before = indexed(previous, field);
    for (const entry of rows(next[field])) {
      const key = entityKey(field, entry);
      const old = key === null ? undefined : before.get(key);
      if (!old || !sameJson(entryBody(old), entryBody(entry))) entry.t = now;
    }
  }
  for (const field of ['balanceOverrides', 'loadKind', 'plates', 'dbLoad', 'dumbbells', 'dayNotes', 'dayPhotos']) {
    const before = isObject(previous[field]) ? previous[field] : {};
    const after = isObject(next[field]) ? next[field] : {};
    for (const [key, value] of Object.entries(after)) {
      if (!isObject(value) || value._ts === undefined) continue;
      const old = isObject(before[key]) ? before[key] : {};
      if (Number(old._ts) !== Number(value._ts) || !sameJson(entryBody(old), entryBody(value))) value._ts = now;
    }
  }

  const previousDeleted = isObject(previous.deleted) ? previous.deleted : {};
  const nextDeleted = isObject(next.deleted) ? next.deleted : {};
  const deleted: Record<string, unknown> = { ...previousDeleted, ...nextDeleted };
  for (const field of stateCollections) {
    const oldRows = field === 'favEx' ? (Array.isArray(previous[field]) ? previous[field] as unknown[] : []) : rows(previous[field]);
    const newRows = field === 'favEx' ? (Array.isArray(next[field]) ? next[field] as unknown[] : []) : rows(next[field]);
    const oldKeys = new Set(oldRows.map(entry => entityKey(field, entry)).filter((key): key is string => key !== null));
    const newKeys = new Set(newRows.map(entry => entityKey(field, entry)).filter((key): key is string => key !== null));
    const priorMap = isObject(previousDeleted[field]) ? previousDeleted[field] : {};
    const nextMap = isObject(nextDeleted[field]) ? nextDeleted[field] : {};
    const map: Record<string, unknown> = { ...priorMap };
    for (const [key, value] of Object.entries(nextMap)) {
      const current = Number(map[key]) || 0, candidate = Number(value) || 0;
      if (Math.abs(candidate) > Math.abs(current) || (Math.abs(candidate) === Math.abs(current) && candidate < current)) map[key] = value;
    }
    for (const entry of oldRows) {
      const key = entityKey(field, entry);
      if (key === null || newKeys.has(key)) continue;
      map[key] = Math.max(now, field === 'favEx' || !isObject(entry) ? 0 : entryTime(field, entry) + 1);
    }
    for (const entry of newRows) {
      const key = entityKey(field, entry);
      if (key === null || oldKeys.has(key)) continue;
      if ((Number(map[key]) || 0) > 0 || field === 'favEx') map[key] = -now;
    }
    if (Object.keys(map).length) deleted[field] = map;
  }
  if (Object.keys(deleted).length) next.deleted = deleted;

  const previousUnit = previous.unit === 'lb' ? 'lb' : 'kg';
  const nextUnit = next.unit === 'lb' ? 'lb' : 'kg';
  if (previousUnit !== nextUnit) next.unitSet = { at: now, convert: true };
  next._ts = now;

  const ownFields = new Set([
    '_ts', '_rev', '_wid', '_wids', 'active', 'unit', 'unitSet', 'resetAt', 'resetIds', 'deleted', 'edited', 'undone',
    'routineOrder', ...stateCollections, 'exWeights', 'balanceOverrides', 'loadKind', 'plates', 'dbLoad', 'dumbbells', 'dayNotes', 'dayPhotos',
  ]);
  const perKeyFields = new Set(['week', 'dayPlan', 'exNotes', 'barWeights']);
  const edited = isObject(next.edited) ? { ...next.edited } : {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (ownFields.has(key)) continue;
    const oldValue = previous[key], newValue = next[key];
    if (perKeyFields.has(key)) {
      const oldMap = isObject(oldValue) ? oldValue : {}, newMap = isObject(newValue) ? newValue : {};
      for (const item of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) {
        if ((item in oldMap) !== (item in newMap) || !sameJson(oldMap[item], newMap[item])) edited[`${key}.${item}`] = now;
      }
    } else if (!sameJson(oldValue, newValue)) edited[key] = now;
  }
  const order = (value: unknown) => rows(value).map(entry => entry.id).filter(id => id != null);
  const oldOrder = order(previous.routines), newOrder = order(next.routines);
  if (!sameJson(oldOrder, newOrder)) edited.routineOrder = now;
  if (Object.keys(edited).length) next.edited = edited;
  return now;
};

// A revision restore is an explicit replacement intent, even when a field happens to equal the
// current value. Renew all merge stamps so a device's older outbox cannot undo that intent.
export const stampMcpRestore = (previous: Record<string, unknown>, next: Record<string, unknown>): void => {
  const now = stampMcpChange(previous, next);
  restoreMerge.stampRestore(next, [previous], now);
  restoreMerge.stampReplace(next, [previous], now);
  restoreMerge.keepReset(previous, next);

  const ownFields = new Set([
    '_ts', '_rev', '_wid', '_wids', '_unstamped', '_prior', 'active', 'unit', 'unitSet', 'resetAt', 'resetIds',
    'deleted', 'edited', 'undone', 'routineOrder', ...stateCollections, 'exWeights',
    'balanceOverrides', 'loadKind', 'plates', 'dbLoad', 'dumbbells', 'dayNotes', 'dayPhotos',
  ]);
  const perKeyFields = new Set(['week', 'dayPlan', 'exNotes', 'barWeights']);
  const edited = isObject(next.edited) ? { ...next.edited } : {};
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (ownFields.has(key)) continue;
    if (perKeyFields.has(key)) {
      const oldMap = isObject(previous[key]) ? previous[key] : {};
      const newMap = isObject(next[key]) ? next[key] : {};
      for (const item of new Set([...Object.keys(oldMap), ...Object.keys(newMap)])) edited[`${key}.${item}`] = now;
    } else {
      edited[key] = now;
    }
  }
  edited.routineOrder = now;
  next.edited = edited;

  for (const field of ['workouts', 'routines', 'customEx', 'equipProfiles', 'gymCards']) {
    const before = new Map(rows(previous[field]).map(entry => [entityKey(field, entry), entry] as const)
      .filter((item): item is readonly [string, Record<string, unknown>] => item[0] !== null));
    for (const entry of rows(next[field])) {
      const key = entityKey(field, entry);
      if (key === null) continue;
      const old = before.get(key);
      const names = new Set([
        ...Object.keys(old ?? {}), ...Object.keys(entry),
        ...(isObject(old?._f) ? Object.keys(old._f) : []), ...(isObject(entry._f) ? Object.keys(entry._f) : []),
      ].filter(name => !['_ts', '_f', '_u', 'id'].includes(name)));
      if (names.size) entry._f = Object.fromEntries([...names].map(name => [name, now]));
      else delete entry._f;
      entry._ts = now;
      delete entry._u;
    }
  }
  for (const field of ['bodyweight', 'measurements']) {
    for (const entry of rows(next[field])) entry.t = now;
  }

  for (const field of ['balanceOverrides', 'loadKind', 'plates', 'dbLoad', 'dumbbells', 'dayNotes', 'dayPhotos']) {
    const before = isObject(previous[field]) ? previous[field] : {};
    const hadTargetMap = isObject(next[field]);
    const after = hadTargetMap ? { ...(next[field] as Record<string, unknown>) } : {};
    for (const key of Object.keys(before)) if (!(key in after)) after[key] = { _ts: now };
    for (const [key, value] of Object.entries(after)) {
      if (isObject(value)) value._ts = now;
      else after[key] = { _ts: now };
    }
    if (hadTargetMap || Object.keys(after).length) next[field] = after;
  }

  if ('unit' in previous || 'unit' in next || 'unitSet' in previous || 'unitSet' in next) {
    next.unitSet = { ...(isObject(next.unitSet) ? next.unitSet : {}), at: now, convert: true };
  }
  next._ts = now;
};
