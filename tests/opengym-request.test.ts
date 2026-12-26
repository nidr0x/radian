import { describe, expect, it } from 'vitest';
import { readJson } from '../functions/lib/auth';
import { parseForm } from '../functions/lib/mcpAuth';
import { readSmallText } from '../functions/lib/radian-api/request';

describe('límites de cuerpos de solicitud', () => {
  it('no materializa JSON de autenticación que supera el límite pequeño', async () => {
    const request = new Request('https://radian.example/api/auth/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'x'.repeat(20_000) }),
    });

    await expect(readJson(request)).resolves.toEqual({});
  });

  it('ignora formularios OAuth que superan el límite pequeño', async () => {
    const request = new Request('https://radian.example/api/mcp/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=refresh_token&${'x'.repeat(20_000)}`,
    });

    expect((await parseForm(request)).toString()).toBe('');
  });

  it('soporta lectura estricta de UTF-8 y cuerpos vacíos opcionales en readSmallText', async () => {
    const emptyRequest = new Request('https://radian.example/api/sync', { method: 'PUT' });
    await expect(readSmallText(emptyRequest, 1024)).resolves.toEqual({ ok: false, reason: 'invalid-body' });
    await expect(readSmallText(emptyRequest, 1024, { allowEmpty: true })).resolves.toEqual({ ok: true, value: '' });

    const invalidUtf8 = new Request('https://radian.example/api/sync', {
      method: 'PUT',
      body: new Uint8Array([0xff, 0xfe]),
    });
    await expect(readSmallText(invalidUtf8, 1024, { fatal: true })).resolves.toEqual({ ok: false, reason: 'invalid-body' });
  });
});
