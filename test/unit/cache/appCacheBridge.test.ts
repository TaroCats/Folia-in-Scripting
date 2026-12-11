import { afterEach, describe, expect, it, vi } from 'vitest';

const USAGE = {
  playlist: 1, lyrics: 2, cover: 3, media: 4, analysis: 5, volumeBalance: 6, mediaCount: 7,
};

describe('app cache bridge (Scripting/WKWebView route)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubApp(fetchImpl?: (url: string, init?: any) => any) {
    const calls: Array<{ url: string; init?: any }> = [];
    vi.stubGlobal('window', { __foliaNativeMode: true });
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      calls.push({ url: String(url), init });
      if (fetchImpl) return fetchImpl(String(url), init);
      const u = String(url);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      let payload: any = { ok: true };
      if (u.includes('/api/cache/usage')) payload = USAGE;
      else if (u.includes('/api/cache/get')) payload = { found: true, kind: 'json', data: { v: 1 }, timestamp: 9 };
      else if (u.includes('/api/cache/keys')) {
        payload = { keys: Array.isArray(body.prefixes) && body.prefixes.length ? ['lyric_a'] : ['lyric_a', 'audio_b'] };
      }
      return { ok: true, status: 200, json: async () => payload };
    }));
    return calls;
  }

  it('stays off outside the app route', async () => {
    vi.stubGlobal('window', {});
    const { isAppCacheRoute } = await import('../../../src/services/appCacheBridge');
    expect(isAppCacheRoute()).toBe(false);
  });

  it('reads entries through the local API and rebuilds JSON values', async () => {
    const calls = stubApp();
    const { appCacheGet } = await import('../../../src/services/appCacheBridge');
    expect(await appCacheGet('lyric_x')).toEqual({ v: 1 });
    expect(calls[0].url).toContain('/api/cache/get?key=lyric_x');
  });

  it('rebuilds blobs from the app base64 payload', async () => {
    stubApp(() => ({
      ok: true,
      status: 200,
      json: async () => ({ found: true, kind: 'blob', base64: 'aGVsbG8=', mime: 'image/png' }),
    }));
    const { appCacheGet } = await import('../../../src/services/appCacheBridge');
    const blob = await appCacheGet<Blob>('cover_x');
    expect(blob).toBeInstanceOf(Blob);
    expect(await (blob as Blob).text()).toBe('hello');
  });

  it('sends blobs as base64 and forwards the GB ceiling', async () => {
    const calls = stubApp();
    const { appCachePut, appCacheSetLimit } = await import('../../../src/services/appCacheBridge');
    await appCachePut('cover_asset_x', new Blob(['abc'], { type: 'image/png' }));
    expect(calls[0].url).toContain('/api/cache/put');
    expect(JSON.parse(calls[0].init.body).kind).toBe('blob');
    await appCacheSetLimit(5);
    expect(JSON.parse(calls[1].init.body)).toEqual({ gb: 5 });
  });

  it('routes cacheRepository reads, writes and key scans through the app', async () => {
    const calls = stubApp();
    const { readCacheEntry, putCacheEntry, getCacheKeysByPrefix } =
      await import('../../../src/services/repositories/cacheRepository');
    expect(await readCacheEntry('lyric_y')).toEqual({ v: 1 });
    await putCacheEntry('lyric_y', { v: 2 });
    expect(await getCacheKeysByPrefix(['lyric_'])).toEqual(['lyric_a']);
    expect(calls.some(c => c.url.includes('/api/cache/put'))).toBe(true);
  });
});
