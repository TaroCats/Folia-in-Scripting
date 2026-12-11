// @ts-nocheck
// 空门面：HiFi 信号路径文案已移除，返回值保持最小形状。
export type HifiVerdictTone = 'accent' | 'muted';
export const isValuePreservingPath = (_path: any) => false;
export const verdictTone = (_verdict: any): HifiVerdictTone => 'muted';
export const signalPathTone = (_path: any): HifiVerdictTone => 'muted';
export const verdictLabel = (_verdict: any, _t: any) => '';
export const verdictTitle = (_verdict: any, _t: any) => '';
export const verdictDescription = (_path: any, _t: any, _platform?: string | null) => null;
export const stageLabel = (_id: any, _t: any) => '';
export const stageStatusLabel = (_status: any, _t: any) => '';
export const formatSampleRate = (_hz?: number | null, _t?: any, _locale?: string): string | null => null;
export const formatDsdRate = (_rate?: number | null, _t?: any, _locale?: string): string | null => null;
export const formatBitDepth = (_bits?: number | null, _t?: any): string | null => null;
export const formatSampleDepth = (_format?: any, _t?: any): string | null => null;
export const formatChannels = (_count?: number | null, _t?: any): string | null => null;
export const formatStageFormat = (_stage: any, _t: any, _locale: string): string | null => null;
