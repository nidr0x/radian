import { MAX_DOCUMENT_BYTES } from '../db/radian/state';
import { authenticateMcpRequest, hasMcpScope, MCP_WRITE_SCOPE, mcpJson, mcpOptions, rateLimitMcp } from '../mcpAuth';
import type { SyncContext } from '../../types';
import { isObject } from './mcp-stamp';
import {
  applyPreview,
  previewChange,
  readNames,
  readTool,
  restoreRevision,
  tools,
  validateArguments,
  writeNames,
  writeTool,
} from './mcp-tools';
import { readSmallText } from './request';

const PROTOCOLS = ['2025-06-18', '2026-07-28'];

const error = (id: unknown, code: number, message: string, data?: Record<string, unknown>) => mcpJson({
  jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) },
}, 200);
const result = (id: unknown, value: unknown, protocol?: string) => mcpJson({ jsonrpc: '2.0', id, result: value }, 200,
  protocol ? { 'MCP-Protocol-Version': protocol } : {});
const toolResult = (id: unknown, value: unknown) => result(id, {
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
  isError: false,
});
const toolError = (id: unknown, message: string, detail: Record<string, unknown>) => result(id, {
  content: [{ type: 'text', text: message }], structuredContent: detail, isError: true,
});

const readBody = async (request: Request) => {
  const text = await readSmallText(request, MAX_DOCUMENT_BYTES);
  if (!text.ok) throw new Error(text.reason === 'too-large' ? 'too_large' : 'invalid_json');
  return JSON.parse(text.value);
};

export const onRadianMcpPost = async (context: SyncContext): Promise<Response> => {
  const limited = await rateLimitMcp(context, 'radian');
  if (limited) return limited;
  let body: unknown;
  try { body = await readBody(context.request); }
  catch (caught) { return error(null, caught instanceof Error && caught.message === 'too_large' ? -32600 : -32700, 'La solicitud MCP no es válida.', { status: caught instanceof Error && caught.message === 'too_large' ? 413 : 400 }); }
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return error(null, -32600, 'La solicitud MCP no es válida.');
  if (!Object.hasOwn(body, 'id') && body.method.startsWith('notifications/')) return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  if (!Object.hasOwn(body, 'id')) return error(null, -32600, 'La solicitud MCP no es válida.');
  const id = body.id;
  const params = isObject(body.params) ? body.params : {};
  if (body.method === 'notifications/initialized') return new Response(null, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  const auth = await authenticateMcpRequest(context);
  if (auth instanceof Response) return auth;
  if (body.method === 'initialize') {
    const requested = isObject(params) && typeof params.protocolVersion === 'string' && PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
    return result(id, { protocolVersion: requested, capabilities: { tools: {} }, serverInfo: { name: 'radian-training', version: '1.0.0' }, instructions: 'Servidor MCP Radian. Las herramientas solo acceden a la cuenta autenticada y respetan los scopes OAuth.' }, requested);
  }
  if (body.method === 'ping') return result(id, {});
  if (body.method !== 'tools/list' && body.method !== 'tools/call') return error(id, -32601, 'Método MCP no disponible.');
  if (body.method === 'tools/list') return result(id, { tools: hasMcpScope(auth.scope, MCP_WRITE_SCOPE) ? tools : tools.filter(tool => !writeNames.has(tool.name)) });
  if (typeof params.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) return error(id, -32602, 'La herramienta solicitada no está disponible.');
  const name = params.name;
  const args = isObject(params.arguments) ? params.arguments : {};
  try { validateArguments(name, args); }
  catch (caught) { return error(id, -32602, caught instanceof Error ? caught.message : 'Los argumentos no son válidos.'); }
  if (readNames.has(name)) {
    try { return toolResult(id, await readTool(auth, name, args)); }
    catch { return error(id, -32000, 'No se pudo completar la consulta.'); }
  }
  if (writeNames.has(name)) {
    try {
      const value = name === 'apply_change' ? await applyPreview(auth, args)
        : name.startsWith('preview_') ? await previewChange(auth, name, args)
          : name === 'restore_revision' ? await restoreRevision(auth, args)
            : await writeTool(auth, name, args);
      if (isObject(value) && 'error' in value && typeof value.error === 'string') return toolError(id, value.error, value);
      return toolResult(id, value);
    } catch (caught) { return error(id, -32602, caught instanceof Error ? caught.message : 'La mutación no es válida.'); }
  }
  return error(id, -32602, 'La herramienta solicitada no está disponible.');
};

export const onRadianMcpGet = async (context: SyncContext): Promise<Response> => {
  const limited = await rateLimitMcp(context, 'radian-get');
  if (limited) return limited;
  const auth = await authenticateMcpRequest(context);
  if (auth instanceof Response) return auth;
  return mcpJson({ error: 'method_not_allowed', message: 'Usa POST para enviar mensajes MCP.' }, 405, { Allow: 'POST, OPTIONS' });
};

export const onRadianMcpOptions = (): Response => mcpOptions();
