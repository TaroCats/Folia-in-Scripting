// @ts-nocheck
// 空门面：HiFi 信号路径已移除。所有 hook 返回 null / false。
export const useIsHifiRoute = () => false;
export const useHifiTrackDeferred = () => false;
export const readHifiPlatform = (): string | null => null;
export const useHifiSignalPath = (): any => null;
