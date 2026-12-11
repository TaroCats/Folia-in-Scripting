// @ts-nocheck
// 空门面：HiFi MediaSession 保活已移除。
export const KEEP_ALIVE_ATTRIBUTE = 'data-hifi-media-session-keep-alive';
export const buildSilentWav = (_seconds?: number, _sampleRate?: number): ArrayBuffer => new ArrayBuffer(0);
export const isExclusiveHifiOutput = (_args: any) => false;
export type KeepAliveAction = 'play' | 'pause' | 'remove';
export const keepAliveAction = (_args: any): KeepAliveAction => 'remove';
export const createMediaSessionKeepAlive = (_ports?: any) => ({ start() {}, stop() {}, update() {} });
export type MediaSessionKeepAlive = ReturnType<typeof createMediaSessionKeepAlive>;
export function useHifiMediaSessionKeepAlive() {}
