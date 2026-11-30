import { describe, expect, it } from 'vitest';
import { onRequestGet as onMcpGet, onRequestOptions as onMcpOptions, onRequestPost as onMcpPost } from '../functions/api/mcp';
import { consentPage } from '../functions/api/mcp/authorize';
import { onRequestGet as onProtectedResourceGet } from '../functions/.well-known/oauth-protected-resource';
import { hasMcpScope, isAllowedRedirectUri, normalizeScope } from '../functions/lib/mcpAuth';
import { requestFingerprint } from '../functions/lib/mcpReceipts';
import type { SyncContext } from '../functions/types';
import { openTestDatabase } from './support/opengym-d1';

const context = (request: Request, env: SyncContext['env'] = {}): SyncContext => ({ request, env });

describe('contrato OAuth y endpoint MCP unificado de Radian', () => {
  it('valida el ámbito de lectura y las URLs de retorno OAuth', () => {
    expect(normalizeScope('radian:read offline_access')).toBe('radian:read offline_access');
    expect(normalizeScope('radian:write')).toBeUndefined();
    expect(isAllowedRedirectUri('https://chat.openai.com/a/radian')).toBe(true);
    expect(isAllowedRedirectUri('http://localhost:8788/callback')).toBe(true);
    expect(isAllowedRedirectUri('https://example.com/callback#fragment')).toBe(false);
    expect(isAllowedRedirectUri('javascript:alert(1)')).toBe(false);
  });

  it('separa lectura y escritura en OAuth', () => {
    expect(normalizeScope('radian:read')).toBe('radian:read');
    expect(normalizeScope('radian:read radian:write offline_access')).toBe('radian:read radian:write offline_access');
    expect(normalizeScope('radian:write')).toBeUndefined();
    expect(hasMcpScope('radian:read', 'radian:write')).toBe(false);
    expect(hasMcpScope('radian:read radian:write', 'radian:write')).toBe(true);
  });

  it('anuncia lectura y escritura en la metadata del recurso protegido', async () => {
    const response = onProtectedResourceGet(context(new Request('https://radian.example/.well-known/oauth-protected-resource')));
    const body = await response.json() as { scopes_supported: string[] };
    expect(body.scopes_supported).toEqual(['radian:read', 'radian:write']);
  });

  it('ajusta el consentimiento al scope solicitado', () => {
    const readOnly = consentPage({ requestId: 'req', csrfToken: 'csrf', clientName: 'Cliente', scope: 'radian:read' });
    const readWrite = consentPage({ requestId: 'req', csrfToken: 'csrf', clientName: 'Cliente', scope: 'radian:read radian:write' });
    expect(readOnly).toContain('Radian · acceso de solo lectura');
    expect(readOnly).toContain('El alcance solicitado solo permite consultar tus datos.');
    expect(readOnly).toContain('Permitir solo lectura');
    expect(readOnly).not.toContain('Permitir leer y modificar');
    expect(readWrite).toContain('Radian · acceso de lectura y modificación');
    expect(readWrite).toContain('El alcance solicitado incluye lectura y, si lo autorizas, modificación de tus datos.');
    expect(readWrite).toContain('Permitir leer y modificar');
  });

  it('genera huellas deterministas independientemente del orden de claves', async () => {
    const first = await requestFingerprint({ b: 2, a: { y: true, x: [1, 2] } });
    const second = await requestFingerprint({ a: { x: [1, 2], y: true }, b: 2 });
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f\d]{64}$/);
  });

  it('enruta /api/mcp al handler unificado por defecto sin variables RADIAN_API u OPENGYM_API', async () => {
    const { database, d1 } = openTestDatabase();
    try {
      const optionsResponse = onMcpOptions();
      expect(optionsResponse.status).toBe(204);

      const postResponse = await onMcpPost(context(new Request('https://radian.example/api/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }), { DB: d1 }));
      expect(postResponse.status).toBe(401);

      const getResponse = await onMcpGet(context(new Request('https://radian.example/api/mcp', {
        method: 'GET',
      }), { DB: d1 }));
      expect(getResponse.status).toBe(401);
    } finally {
      database.close();
    }
  });
});
