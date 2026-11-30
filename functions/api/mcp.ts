import { onRadianMcpGet, onRadianMcpOptions, onRadianMcpPost } from '../lib/radian-api/mcp';
import type { SyncContext } from '../types';

export const onRequestPost = (context: SyncContext): Promise<Response> => onRadianMcpPost(context);
export const onRequestGet = (context: SyncContext): Promise<Response> => onRadianMcpGet(context);
export const onRequestOptions = (): Response => onRadianMcpOptions();
