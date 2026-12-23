// src/services/appCacheBridge.ts
//
// Web-side client for the cache store owned by the Scripting app. On the WKWebView route the
// real bytes live in the app's FileManager directory and are reached through the local HTTP API
// served by localServer.ts. Electron and browser builds never take these branches, so their
// Dexie / OPFS behaviour (and all existing tests) stay unchanged.

import type { CacheUsage } from './repositories/cacheUsage';
import type { CacheCategory } from './repositories/cacheRepository';

/** True only on the app-hosted WKWebView route, where the app owns every cache byte. */
export const isAppCacheRoute = (): boolean =>
    typeof window !== 'undefined' && (window as unknown as { __foliaNativeMode?: boolean }).__foliaNativeMode === true;

type CacheGetReply = {
    found: boolean;
    kind?: 'json' | 'blob';
    data?: unknown;
    base64?: string;
    mime?: string;
    timestamp?: number;
};

async function post(path: string, body: Record<string, unknown>): Promise<any> {
    const response = await fetch(`/api/cache/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`app cache ${path} failed: ${response.status}`);
    return response.json();
}

async function get(path: string, params: Record<string, string>): Promise<any> {
    const query = new URLSearchParams(params).toString();
    const response = await fetch(`/api/cache/${path}?${query}`);
    if (!response.ok) throw new Error(`app cache ${path} failed: ${response.status}`);
    return response.json();
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = '';
    // Chunked so a large audio Blob never blows the argument limit of fromCharCode.
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
    return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

function base64ToBlob(base64: string, mime: string): Blob {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime || 'application/octet-stream' });
}

/** Read one entry. Blob values are reconstructed from the app's base64 payload. */
export async function appCacheGet<T>(key: string): Promise<T | null> {
    const reply = await get('get', { key }) as CacheGetReply;
    if (!reply.found) return null;
    if (reply.kind === 'blob') return base64ToBlob(reply.base64 ?? '', reply.mime ?? '') as T;
    return reply.data as T;
}

/** Write one entry. Blobs are sent as base64 because the local API carries JSON. */
export async function appCachePut(key: string, value: unknown): Promise<void> {
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
        await post('put', { key, kind: 'blob', data: await blobToBase64(value), mime: value.type || 'application/octet-stream' });
        return;
    }
    await post('put', { key, kind: 'json', data: value ?? null });
}

export async function appCacheDelete(key: string): Promise<void> {
    await post('delete', { key });
}

export async function appCacheKeys(prefixes: string[]): Promise<string[]> {
    const reply = await post('keys', { prefixes });
    return Array.isArray(reply.keys) ? reply.keys.map(String) : [];
}

export async function appCacheUsage(): Promise<CacheUsage> {
    return (await get('usage', {})) as CacheUsage;
}

export async function appCacheClear(category: CacheCategory | 'source'): Promise<void> {
    await post('clear', { category });
}

export async function appCacheClearAll(): Promise<void> {
    await post('clearAll', {});
}

export async function appCacheSetLimit(gb: number): Promise<void> {
    await post('limit', { gb });
}
