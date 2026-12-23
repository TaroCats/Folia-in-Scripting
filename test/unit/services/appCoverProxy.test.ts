import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOriginalCoverUrl, getSizedCoverUrl } from '../../../src/utils/coverUrl';

// test/unit/services/appCoverProxy.test.ts
// On the Scripting app route remote covers keep their display URL and are warmed through
// the app's cached /api/cover relay in the background.

const APPLE_COVER = 'https://is1-ssl.mzstatic.com/image/thumb/Music/v4/ab/cd/source/100x100bb.jpg';

const captureFetch = () => {
    const fetchMock = vi.fn((_input: string, _init?: RequestInit) => Promise.resolve({} as Response));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
};

describe('app cover proxy', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('keeps the CDN URL outside the app route', () => {
        vi.stubGlobal('window', {});
        expect(getSizedCoverUrl(APPLE_COVER, 512)).toBe(APPLE_COVER.replace('100x100bb', '512x512bb'));
        expect(getOriginalCoverUrl(APPLE_COVER)).toBe(APPLE_COVER.replace('100x100bb', '5000x5000bb'));
    });

    it('keeps the display URL and warms the cache relay on the app route', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('window', { __foliaNativeMode: true });
        const fetchMock = captureFetch();
        const sized = getSizedCoverUrl(APPLE_COVER, 512);
        expect(sized).toBe(APPLE_COVER.replace('100x100bb', '512x512bb'));
        expect(fetchMock).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchMock).toHaveBeenCalled();
        const call = fetchMock.mock.calls[0];
        const requestUrl = call[0];
        const relay = new URL(requestUrl, 'http://127.0.0.1');
        expect(relay.pathname).toBe('/api/cover');
        expect(relay.searchParams.get('size')).toBe('512');
        expect(relay.searchParams.get('url')).toBe(sized);
        expect(relay.searchParams.get('warm')).toBe('1');
        expect(relay.searchParams.get('key')).toBe('apple:/image/thumb/Music/v4/ab/cd/source/*');
        expect(call.length).toBe(1);

        expect(getOriginalCoverUrl(APPLE_COVER)).toBe(APPLE_COVER.replace('100x100bb', '5000x5000bb'));
        getSizedCoverUrl(APPLE_COVER, 256);
        getSizedCoverUrl(APPLE_COVER, 1024);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('leaves local cover URLs untouched', () => {
        vi.stubGlobal('window', { __foliaNativeMode: true });
        captureFetch();
        expect(getSizedCoverUrl('/__folia_cover/abc', 512)).toBe('/__folia_cover/abc?size=512');
        expect(getSizedCoverUrl('folia-cover://asset/x', 512)).toBe('folia-cover://asset/x?size=512');
    });

    it('leaves loopback Navidrome mirror covers to the app mirror cache', async () => {
        vi.useFakeTimers();
        vi.stubGlobal('window', { __foliaNativeMode: true });
        const fetchMock = captureFetch();
        const mirror = 'http://127.0.0.1:8899/api/mirror/rest/getCoverArt?id=al-1&size=256';
        const display = getSizedCoverUrl(mirror, 512);
        expect(display).toContain('/api/mirror/rest/getCoverArt');
        expect(display).toContain('size=512');
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchMock).not.toHaveBeenCalled();

        const otherLocal = 'http://127.0.0.1:8899/assets/cover.jpg';
        expect(getSizedCoverUrl(otherLocal, 512)).toBe(otherLocal);
    });
});
