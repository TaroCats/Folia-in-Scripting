// Bridge for the native Scripting settings sheet: applies a single app-owned preference to the
// running page's own stores, so the 可视化 / 播放页设置 fields take effect immediately without
// writing localStorage and reloading the WebView. The native side calls
// window.__foliaApplyWebPreference(field, value) after persisting its own Settings copy.
import type { LyricRenderQuality, VisualizerBackgroundMode, VisualizerFrameRate, VisualizerMode } from '../types';
import { useLyricSettingsStore } from '../stores/useLyricSettingsStore';
import { usePlayerChromeSettingsStore } from '../stores/usePlayerChromeSettingsStore';
import { useTypographySettingsStore } from '../stores/useTypographySettingsStore';
import { useVisualizerSettingsStore } from '../stores/useVisualizerSettingsStore';

/** The subset of app Settings that can be applied through the live bridge. */
export const LIVE_WEB_PREFERENCE_FIELDS = [
    'visualizerOpacity',
    'visualizerFrameRate',
    'lyricRenderQuality',
    'visualizerMode',
    'visualizerBackgroundMode',
    'transparentPlayerBackground',
    'lyricsFontScale',
    'subtitleFontScale',
    'lyricTimelineOffsetMs',
    'showSubtitleTranslation',
] as const;

export type LiveWebPreferenceField = typeof LIVE_WEB_PREFERENCE_FIELDS[number];

const LIVE_WEB_PREFERENCE_FIELD_SET: ReadonlySet<string> = new Set(LIVE_WEB_PREFERENCE_FIELDS);

const LYRIC_RENDER_QUALITY_PRESETS: Record<string, Partial<LyricRenderQuality>> = {
    low: { scale: 0.75, antialias: 'off' },
    medium: { scale: 1, antialias: 'off' },
    high: { scale: 1, antialias: 'auto' },
    ultra: { scale: 1.5, antialias: 'on' },
};

type ScriptingWebPreferencesWindow = Window & {
    __foliaApplyWebPreference?: (field: string, value: unknown) => boolean;
};

export const isLiveWebPreferenceField = (field: string): field is LiveWebPreferenceField =>
    LIVE_WEB_PREFERENCE_FIELD_SET.has(field);

/** Apply one field to the page's store immediately. Returns false for an unknown field/value. */
export function applyScriptingWebPreference(field: string, value: unknown): boolean {
    if (!isLiveWebPreferenceField(field)) return false;

    switch (field) {
        case 'visualizerOpacity': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            useVisualizerSettingsStore.getState().handleSetVisualizerOpacity(value);
            return true;
        }
        case 'visualizerFrameRate': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            useVisualizerSettingsStore.getState().handleSetVisualizerFrameRate(value as VisualizerFrameRate);
            return true;
        }
        case 'lyricRenderQuality': {
            const preset = LYRIC_RENDER_QUALITY_PRESETS[String(value)];
            if (!preset) return false;
            useVisualizerSettingsStore.getState().handleSetLyricRenderQuality(preset);
            return true;
        }
        case 'visualizerMode': {
            useVisualizerSettingsStore.getState().handleSetVisualizerMode(String(value) as VisualizerMode, { notify: false });
            return true;
        }
        case 'visualizerBackgroundMode': {
            useVisualizerSettingsStore.getState().handleSetVisualizerBackgroundMode(String(value) as VisualizerBackgroundMode);
            return true;
        }
        case 'transparentPlayerBackground': {
            usePlayerChromeSettingsStore.getState().handleToggleTransparentPlayerBackground(value === true);
            return true;
        }
        case 'lyricsFontScale': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            useTypographySettingsStore.getState().handleSetLyricsFontScale(value);
            return true;
        }
        case 'subtitleFontScale': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            useTypographySettingsStore.getState().handleSetSubtitleFontScale(value);
            return true;
        }
        case 'lyricTimelineOffsetMs': {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            useLyricSettingsStore.getState().handleSetGlobalLyricTimelineOffsetMs(value);
            return true;
        }
        case 'showSubtitleTranslation': {
            useTypographySettingsStore.getState().handleToggleShowSubtitleTranslation(value === true);
            return true;
        }
        default:
            return false;
    }
}

/**
 * Install `window.__foliaApplyWebPreference`. Safe to call more than once. Returns an unregister fn.
 * Registered unconditionally: the native host is the only caller.
 */
export function installScriptingWebPreferencesBridge(): () => void {
    if (typeof window === 'undefined') return () => {};
    const target = window as ScriptingWebPreferencesWindow;
    target.__foliaApplyWebPreference = applyScriptingWebPreference;
    return () => {
        if ((window as ScriptingWebPreferencesWindow).__foliaApplyWebPreference === applyScriptingWebPreference) {
            delete (window as ScriptingWebPreferencesWindow).__foliaApplyWebPreference;
        }
    };
}
