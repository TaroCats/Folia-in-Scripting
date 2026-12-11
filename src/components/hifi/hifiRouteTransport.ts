// @ts-nocheck
// 空门面：HiFi 路由传输已移除。所有 seek/resume 返回 false 表示未接管。
export type HifiPlaySong = any;
export const bindHifiPlayIntent = (_ref: any) => {};
export const isHifiTrackStarted = (_trackKey: string) => false;
export const markHifiTrackStarted = (_trackKey: string) => {};
export const spendHifiPlayIntent = (_trackKey: string) => false;
export const spendAdoptedPlayIntent = (_trackKey: string) => false;
export const clearQueueEndReplay = () => {};
export const armQueueEndReplay = (_track: any, _getPlaySong: any) => {};
export const moveHifiTrackToWeb = (_playSong: any, _track: any, _label: string) => {};
export const holdHifiTrackForDevice = (_trackKey: string) => {};
export const resumeHifiPlayback = () => false;
export const seekHifiRoute = (_timeSec: number, _opts: any = {}) => false;
