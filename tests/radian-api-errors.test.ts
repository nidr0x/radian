import { describe, expect, it, vi } from 'vitest';
import { onRequest } from '../functions/_middleware';
import { apiMessage, preferredApiLocale } from '../functions/lib/api-errors';
import type { SyncContext } from '../functions/types';

const reqWithLang = (header?: string) => new Request('https://radian.example/api/data', {
  headers: header ? { 'Accept-Language': header } : {},
});

describe('API error localization', () => {
  it('defaults to Spanish when Accept-Language is absent or empty', () => {
    expect(preferredApiLocale()).toBe('es');
    expect(preferredApiLocale(reqWithLang())).toBe('es');
    expect(preferredApiLocale(reqWithLang('   '))).toBe('es');
  });

  it('selects Spanish or English based on Accept-Language quality weights', () => {
    expect(preferredApiLocale(reqWithLang('es-ES,en;q=0.8'))).toBe('es');
    expect(preferredApiLocale(reqWithLang('en-US,es;q=0.5'))).toBe('en');
    expect(preferredApiLocale(reqWithLang('fr-FR,fr;q=0.9'))).toBe('en');
    expect(preferredApiLocale(reqWithLang('fr;q=0.9,es;q=0.8'))).toBe('es');
    expect(preferredApiLocale(reqWithLang('de;q=0.9,en-GB;q=0.7'))).toBe('en');
  });

  it('returns localized error copy from middleware without altering status codes', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const enResponse = await onRequest({
        request: new Request('https://radian.example/api/broken', {
          headers: { 'Accept-Language': 'en-US,en;q=0.9', 'cf-ray': 'ray-en' },
        }),
        env: {} as SyncContext['env'],
        next: async () => { throw new Error('boom'); },
      });
      expect(enResponse.status).toBe(500);
      expect(await enResponse.json()).toEqual({
        error: 'internal_error',
        message: apiMessage('internal_error', reqWithLang('en-US')),
        requestId: 'ray-en',
      });

      const esResponse = await onRequest({
        request: new Request('https://radian.example/api/broken', {
          headers: { 'cf-ray': 'ray-es' },
        }),
        env: {} as SyncContext['env'],
        next: async () => { throw new Error('boom'); },
      });
      expect(esResponse.status).toBe(500);
      expect(await esResponse.json()).toEqual({
        error: 'internal_error',
        message: 'No se ha podido completar la solicitud.',
        requestId: 'ray-es',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
