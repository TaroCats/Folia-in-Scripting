// @ts-nocheck
// 空门面：HiFi MPRIS 已移除。
import { create } from 'zustand';
export const getHifiMprisApi = (): any => null;
export const useHifiMprisStatusStore = create<any>(() => ({ registered: null }));
export const hasMainProcessMediaControls = (_registered?: any): boolean => false;
export const useMainProcessMediaControls = (): boolean => false;
export const mprisStatusOf = (_playerState: any, _isNowPlayingStageActive: boolean): 'Playing' | 'Paused' | 'Stopped' => 'Stopped';
export const buildMprisState = (_args: any): any => ({});
export const readMprisArtwork = async (_url: string, _fetchImpl?: any): Promise<any> => null;
export function useHifiMpris(_params: any) {}
