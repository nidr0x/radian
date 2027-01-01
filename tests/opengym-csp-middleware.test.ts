import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { onRequest } from '../functions/_middleware';
import type { SyncContext } from '../functions/types';

const makeContext = (
  url = 'https://radian.example/api/health',
  headers: Record<string, string> = {},
  next: () => Promise<Response> = async () => new Response('ok', { status: 200 }),
) => ({
  request: new Request(url, { headers }),
  env: {} as SyncContext['env'],
  params: {},
  next,
});

describe('Pages Functions middleware', () => {
  it('includes the exact SHA-256 hash of the inline boot script in Content-Security-Policy', async () => {
    const html = readFileSync(new URL('../frontend/index.html', import.meta.url), 'utf8');
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const expectedHash = `sha256-${createHash('sha256').update(match![1]).digest('base64')}`;

    const response = await onRequest(makeContext());
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain(`'${expectedHash}'`);
  });

  it('propagates cf-ray as X-Request-Id or generates a fallback ID', async () => {
    const withRay = await onRequest(makeContext('https://radian.example/api/health', { 'cf-ray': 'ray-12345' }));
    expect(withRay.headers.get('X-Request-Id')).toBe('ray-12345');

    const withoutRay = await onRequest(makeContext());
    const generated = withoutRay.headers.get('X-Request-Id');
    expect(generated).toBeTruthy();
    expect(generated).not.toBe('ray-12345');
  });

  it('correlates unhandled errors with X-Request-Id in response body and error log', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await onRequest(
        makeContext('https://radian.example/api/broken', { 'cf-ray': 'ray-err-99' }, async () => {
          throw new TypeError('boom');
        }),
      );
      expect(response.status).toBe(500);
      expect(response.headers.get('X-Request-Id')).toBe('ray-err-99');
      expect(await response.json()).toEqual({
        error: 'internal_error',
        message: 'No se ha podido completar la solicitud.',
        requestId: 'ray-err-99',
      });
      expect(errorSpy).toHaveBeenCalledWith('Unhandled Pages Function error', expect.objectContaining({
        path: '/api/broken',
        error: 'TypeError',
        message: 'boom',
        stack: expect.any(String),
        requestId: 'ray-err-99',
      }));
    } finally {
      errorSpy.mockRestore();
    }
  });
});
