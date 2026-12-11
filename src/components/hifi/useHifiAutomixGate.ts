// @ts-nocheck
// 空门面：HiFi automix 门控已移除，恒不阻塞。
export type HifiAutomixGateInput = any;
export const hifiBlocksAutomix = (..._args: any[]) => false;
export function useHifiAutomixGate(): boolean { return false; }
