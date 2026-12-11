// @ts-nocheck
import { create } from 'zustand';
// 空门面：HiFi 信号路径面板状态已移除。
export const useHifiPanelStore = create<any>(() => ({
  openSignalPath() {}, closeSignalPath() {},
}));
export const openHifiSignalPath = () => useHifiPanelStore.getState().openSignalPath();
export const closeHifiSignalPath = () => useHifiPanelStore.getState().closeSignalPath();
