import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const loadSw = (fetchImpl: (request: Request) => Promise<Response>) => {
  const listeners = new Map<string, (event: unknown) => void>();
  const cachePut = vi.fn(async () => undefined);
  const cacheMatch = vi.fn(async () => undefined);
  const fakeCache = { put: cachePut, match: cacheMatch };
  const fakeCaches = {
    open: vi.fn(async () => fakeCache),
    match: cacheMatch,
    keys: vi.fn(async () => []),
  };
  const location = new URL('https://radian.example/');
  const sandbox = {
    self: {
      registration: { scope: 'https://radian.example/' },
      addEventListener: (type: string, handler: (event: unknown) => void) => {
        listeners.set(type, handler);
      },
    },
    location,
    caches: fakeCaches,
    fetch: vi.fn(fetchImpl),
    URL,
    Response,
    Headers,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
  };
  const source = readFileSync(resolve(process.cwd(), 'frontend/public/sw.js'), 'utf8');
  vm.runInNewContext(source, sandbox, { filename: 'sw.js' });
  const dispatchFetch = async (request: { url: string; method?: string; mode?: string; headers?: Headers }) => {
    const handler = listeners.get('fetch');
    if (!handler) throw new Error('fetch listener not registered');
    let responded: Promise<Response> | undefined;
    handler({
      request: {
        url: request.url,
        method: request.method ?? 'GET',
        mode: request.mode ?? 'cors',
        headers: request.headers ?? new Headers(),
      },
      respondWith: (promise: Promise<Response>) => {
        responded = promise;
      },
      waitUntil: () => undefined,
    });
    if (!responded) throw new Error('respondWith was not called');
    const response = await responded;
    // Allow cache.put promise chain to settle
    await new Promise((r) => setTimeout(r, 10));
    return response;
  };
  return { dispatchFetch, cachePut };
};

describe('service worker runtime fetch cache guard', () => {
  it('does not cache redirected 200 responses for assets', async () => {
    const { dispatchFetch, cachePut } = loadSw(async () => ({
      ok: true,
      redirected: true,
      headers: new Headers({ 'content-type': 'application/javascript' }),
      clone: () => new Response('login'),
    } as unknown as Response));

    const res = await dispatchFetch({ url: 'https://radian.example/assets/app.js' });
    expect(res.ok).toBe(true);
    expect(cachePut).not.toHaveBeenCalled();
  });

  it('does not cache text/html responses for non-navigation asset requests', async () => {
    const { dispatchFetch, cachePut } = loadSw(async () => new Response('<html>login</html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }));

    const res = await dispatchFetch({ url: 'https://radian.example/assets/app.js', mode: 'cors' });
    expect(res.ok).toBe(true);
    expect(cachePut).not.toHaveBeenCalled();
  });

  it('caches valid 200 JavaScript responses for assets', async () => {
    const { dispatchFetch, cachePut } = loadSw(async () => new Response('console.log(1)', {
      status: 200,
      headers: { 'content-type': 'application/javascript' },
    }));

    const res = await dispatchFetch({ url: 'https://radian.example/assets/app.js', mode: 'cors' });
    expect(res.ok).toBe(true);
    expect(cachePut).toHaveBeenCalledTimes(1);
  });

  it('caches valid 200 text/html responses for navigation requests', async () => {
    const { dispatchFetch, cachePut } = loadSw(async () => new Response('<!doctype html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }));

    const res = await dispatchFetch({ url: 'https://radian.example/', mode: 'navigate' });
    expect(res.ok).toBe(true);
    expect(cachePut).toHaveBeenCalledTimes(1);
  });
});
