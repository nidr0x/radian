import { apiMessage } from '../lib/api-errors';
import { enforceAuthRateLimit, getAuthenticatedContext, isRecord, json } from '../lib/auth';
import { MAX_DOCUMENT_BYTES, readGymState, writeGymState } from '../lib/db/radian/state';
import { readSmallText } from '../lib/radian-api/request';
import type { SyncContext } from '../types';

const validBaseRevision = (value: unknown): boolean => value === undefined
  || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);

const validBaseWriteId = (value: unknown): boolean => value === undefined
  || value === null
  || (typeof value === 'string' && value.length > 0 && value.length <= 128);
const MAX_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 1024;

export const onRequestGet = async (context: SyncContext): Promise<Response> => {
  const authenticated = await getAuthenticatedContext(context);
  if (authenticated instanceof Response) return authenticated;
  const snapshot = await readGymState(authenticated.env.DB!, authenticated.user.id);
  return json({ state: snapshot.state, rev: snapshot.rev });
};

export const onRequestPut = async (context: SyncContext): Promise<Response> => {
  const authenticated = await getAuthenticatedContext(context);
  if (authenticated instanceof Response) return authenticated;
  const rateLimit = await enforceAuthRateLimit(context, 'sync-put', authenticated.user.id);
  if (rateLimit) return rateLimit;

  const input = await readSmallText(context.request, MAX_REQUEST_BYTES);
  if (!input.ok) return json(input.reason === 'too-large'
    ? { error: 'payload_too_large', message: apiMessage('payload_too_large', context.request) }
    : { error: 'invalid_json', message: apiMessage('invalid_json', context.request) }, input.reason === 'too-large' ? 413 : 400);

  let body: unknown;
  try { body = JSON.parse(input.value); }
  catch { return json({ error: 'invalid_json', message: apiMessage('invalid_json', context.request) }, 400); }
  if (!isRecord(body) || !isRecord(body.state) || !validBaseRevision(body.baseRev) || !validBaseWriteId(body.baseWid)) {
    return json({ error: 'invalid_payload', message: apiMessage('invalid_payload', context.request) }, 400);
  }

  const state = body.stamped === false ? { ...body.state, _ts: Date.now() } : body.state;
  const result = await writeGymState(authenticated.env.DB!, authenticated.user.id, {
    state,
    ...(typeof body.baseRev === 'number' ? { baseRev: body.baseRev } : {}),
    ...(typeof body.baseWid === 'string' || body.baseWid === null ? { baseWid: body.baseWid } : {}),
  });

  if (!result.ok && 'conflict' in result) {
    return json({ error: 'conflict', message: apiMessage('conflict', context.request), ...result.conflict }, 409);
  }
  if (!result.ok) {
    const status = result.error === 'payload_too_large' || result.error === 'field_too_large' ? 413
      : result.error === 'media_cleanup_in_progress' ? 409 : 400;
    return json({ error: result.error, message: apiMessage('save_failed', context.request) }, status);
  }
  return json({ rev: result.rev, wid: result.wid });
};
