// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import {
    applyScriptingWebPreference,
    installScriptingWebPreferencesBridge,
} from '@/services/scriptingWebPreferencesBridge';
import { useVisualizerSettingsStore } from '@/stores/useVisualizerSettingsStore';

const bridgeWindow = window as Window & {
    __foliaApplyWebPreference?: (field: string, value: unknown) => boolean;
};

describe('scriptingWebPreferencesBridge', () => {
    afterEach(() => {
        delete bridgeWindow.__foliaApplyWebPreference;
    });

    it('applies the 可视化 fields to the live store without a reload', () => {
        expect(applyScriptingWebPreference('visualizerOpacity', 0.5)).toBe(true);
        expect(useVisualizerSettingsStore.getState().visualizerOpacity).toBe(0.5);
        expect(localStorage.getItem('visualizer_opacity')).toBe('0.5');

        expect(applyScriptingWebPreference('lyricRenderQuality', 'ultra')).toBe(true);
        expect(useVisualizerSettingsStore.getState().lyricRenderQuality).toEqual({ scale: 1.5, antialias: 'on' });
    });

    it('exposes window.__foliaApplyWebPreference and ignores unknown fields', () => {
        const uninstall = installScriptingWebPreferencesBridge();
        expect(bridgeWindow.__foliaApplyWebPreference?.('visualizerOpacity', 0.7)).toBe(true);
        expect(useVisualizerSettingsStore.getState().visualizerOpacity).toBe(0.7);
        expect(applyScriptingWebPreference('notAWebPreference', 1)).toBe(false);
        uninstall();
        expect(bridgeWindow.__foliaApplyWebPreference).toBeUndefined();
    });
});
