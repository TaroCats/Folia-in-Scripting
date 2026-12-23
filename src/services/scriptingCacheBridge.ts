// src/services/scriptingCacheBridge.ts
//
// Page-side cache manager for the Scripting (WKWebView) route. The native app's Settings sheet
// no longer draws the old web "缓存详情" UI — it drives these same service functions through the
// documentStart bridge: native evaluates `window.__foliaCacheBridge.request(op, payload)`, this
// module's registered `__foliaCacheHandler` runs the operation against the same IndexedDB/asset
// store the web settings used, and posts the resulting usage snapshot back over `foliaNative`.
//
// Keeping the operations here (rather than reimplementing them natively) is what makes the
// migrated cache behaviour identical to the old web feature: one store, one set of clear rules.

import { clearCacheByCategory, clearAllData, getCacheUsageByCategory } from './db';
import { appCacheClear, appCacheKeys, appCachePut, appCacheSetLimit, isAppCacheRoute } from './appCacheBridge';
import { appDatabase } from './appDatabase';
import { useAudioSettingsStore } from '../stores/useAudioSettingsStore';
import { forgetSettledDrumHits } from './analysis/drumHits';
import { clearBalanceRuntime } from './volumeBalance/balanceRecords';

type CacheWindow = Window & {
  __foliaCacheHandler?: (op: string, payload: Record<string, unknown>) => void;
  __foliaNativeCommand?: (command: Record<string, unknown>) => boolean;
};

const cacheWindow = (): CacheWindow | null =>
  typeof window === 'undefined' ? null : (window as CacheWindow);

/** Post a cache result back to the native sheet (same channel playback state uses). */
function answer(op: string, ok: boolean, usage: Record<string, number> | null, error?: string): void {
  try {
    cacheWindow()?.__foliaNativeCommand?.({
      cmd: '__cacheResult',
      op,
      ok,
      ...(usage ?? {}),
      ...(error ? { error } : {}),
    });
  } catch {
    // The bridge is best-effort; a failed post must never throw into the handler.
  }
}

const CACHE_CATEGORIES = new Set([
  'source',
  'playlist',
  'lyrics',
  'cover',
  'media',
  'analysis',
  'volumeBalance',
]);

/** Run one cache op and push the refreshed usage. Never lets a failure escape into the page. */
async function run(op: string, payload: Record<string, unknown>): Promise<void> {
  try {
    if (op === 'usage') {
      answer(op, true, await getCacheUsageByCategory());
      return;
    }

    if (op === 'clear') {
      const category = String(payload.category ?? '');
      if (!CACHE_CATEGORIES.has(category)) {
        answer(op, false, null, 'unknown category');
        return;
      }
      if (category === 'source') {
        // App-owned bucket: provider snapshots, playlists and playlist track/detail caches.
        await appCacheClear('source');
        answer(op, true, await getCacheUsageByCategory());
        return;
      }
      // Same in-memory resets the web settings sheet performed, or a later write would restore
      // the very readings we just cleared.
      if (category === 'volumeBalance') clearBalanceRuntime();
      if (category === 'analysis') forgetSettledDrumHits();
      await clearCacheByCategory(category as Parameters<typeof clearCacheByCategory>[0]);
      answer(op, true, await getCacheUsageByCategory());
      return;
    }

    if (op === 'clearAll') {
      await clearAllData();
      answer(op, true, await getCacheUsageByCategory());
      return;
    }

    if (op === 'mediaCache') {
      useAudioSettingsStore.getState().handleToggleMediaCache(payload.enabled === true);
      answer(op, true, await getCacheUsageByCategory());
      return;
    }

    if (op === 'cacheLimit') {
      const gb = Number(payload.gb);
      const nextGb = Number.isFinite(gb) && gb >= 0 ? gb : 0;
      useAudioSettingsStore.getState().handleSetMediaCacheLimitGb(nextGb);
      // The app owns the ceiling: persist and prune there, not only in the page's localStorage.
      if (isAppCacheRoute()) await appCacheSetLimit(nextGb);
      answer(op, true, await getCacheUsageByCategory());
      return;
    }

    answer(op, false, null, 'unknown op');
  } catch (error) {
    answer(op, false, null, String(error));
  }
}

/**
 * One-time lift of the old IndexedDB cache into the app-owned store. Runs only on the app route;
 * an app store that already has entries is left untouched, so this never overwrites newer data.
 */
async function migrateLegacyCacheToApp(): Promise<void> {
  if (!isAppCacheRoute()) return;
  try {
    if ((await appCacheKeys([])).length > 0) return;
    let moved = 0;
    for (const table of ['api_cache', 'user_cache', 'media_cache', 'metadata_cache'] as const) {
      const rows = await appDatabase.table(table).toArray();
      for (const row of rows) {
        await appCachePut(row.key, row.data);
        moved += 1;
      }
    }
    if (moved > 0) console.log(`[Cache] Migrated ${moved} legacy entries to the app cache store`);
  } catch (error) {
    console.warn('[Cache] Legacy cache migration failed:', error);
  }
}

/**
 * Register `window.__foliaCacheHandler`. Safe to call more than once. Returns an unregister fn.
 * Only meaningful on the native route, but registering unconditionally is harmless (the bridge
 * object is only invoked by the native host).
 */
export function installScriptingCacheBridge(): () => void {
  const target = cacheWindow();
  if (!target) return () => {};
  target.__foliaCacheHandler = (op: string, payload: Record<string, unknown>) => {
    void run(op, payload ?? {});
  };
  void migrateLegacyCacheToApp();
  return () => {
    if (cacheWindow()?.__foliaCacheHandler) delete cacheWindow()!.__foliaCacheHandler;
  };
}
