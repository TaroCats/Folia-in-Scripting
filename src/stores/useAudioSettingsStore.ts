// src/stores/useAudioSettingsStore.ts
// Audio output and the media cache: stream quality, output device, how queued
// songs are added, and the cache ceiling.
//
// volume / isMuted / loopMode live here too. They are playback state rather than settings, but
// they are audio-output state, and this is their nearest owner until the Phase B transport store
// exists — at which point they may move once more.

import { create } from 'zustand';
import type { AudioQualityPreference } from '../types/onlineMusic';
import { type QueueAddBehavior } from '../types';
import { getStoredBoolean, setStoredBoolean } from './storagePrimitives';
import { setStatusMessage } from './useStatusMessageStore';
import { nextLoopMode } from '../utils/loopMode';
import i18n from '../i18n/config';

export const CACHE_SIZE_KEY = 'folia_cache_size';

export const ENABLE_MEDIA_CACHE_KEY = 'folia_enable_media_cache';

/** What the toggle used to write to, before it was corrected to the prefixed key above. */
export const LEGACY_ENABLE_MEDIA_CACHE_KEY = 'enable_media_cache';

export const MEDIA_CACHE_LIMIT_GB_KEY = 'folia_media_cache_limit_gb';

/** Lab switch: start the restored last session playing instead of waiting for a press. */
export const AUTO_PLAY_ON_LAUNCH_KEY = 'folia_auto_play_on_launch';

export const ENABLE_TRANSCODE_FALLBACK_KEY = 'folia_enable_transcode_fallback';

/** Whether finished plays of online NetEase tracks are reported to the signed-in account. */
export const NETEASE_SCROBBLE_KEY = 'folia_netease_scrobble';
// The listening report setting, one per source that takes reports (Folium 2.0 plan §7): stored under
// `folia_playback_report:<source id>`, except where a source kept its own key before (LEGACY_PLAYBACK_REPORT_KEYS).
export const PLAYBACK_REPORT_KEY_PREFIX = 'folia_playback_report:';
// The one source whose setting was stored before the setting became per source: it keeps reading and writing its
// old key, so the choice made then stands (and an older build still reads it).
const LEGACY_PLAYBACK_REPORT_KEYS: Readonly<Record<string, string>> = { netease: NETEASE_SCROBBLE_KEY };

/** Where the listening report setting of `providerId` is stored. */
export const playbackReportStorageKey = (providerId: string): string => (
    LEGACY_PLAYBACK_REPORT_KEYS[providerId] ?? PLAYBACK_REPORT_KEY_PREFIX + providerId
);

/*
 * The stored listening report setting of `providerId`, read and written here only. The new keys are spelt
 * `PLAYBACK_REPORT_KEY_PREFIX + providerId` at the call, which is how the storage key registry
 * (src/services/settingsTransfer/settingDestinations.ts, D507) reads a key with a variable part: as `folia_playback_report:*`.
 */
const readStoredPlaybackReport = (providerId: string): boolean => {
    const legacyKey = LEGACY_PLAYBACK_REPORT_KEYS[providerId];
    return legacyKey
        ? getStoredBoolean(legacyKey, false)
        : getStoredBoolean(PLAYBACK_REPORT_KEY_PREFIX + providerId, false);
};

const writeStoredPlaybackReport = (providerId: string, enable: boolean): void => {
    const legacyKey = LEGACY_PLAYBACK_REPORT_KEYS[providerId];
    if (legacyKey) setStoredBoolean(legacyKey, enable);
    else setStoredBoolean(PLAYBACK_REPORT_KEY_PREFIX + providerId, enable);
};

/** Whether pause fades out and resume fades in (services/playbackFade). On unless switched off. */
export const PLAYBACK_FADE_KEY = 'folia_playback_fade_enabled';

/**
 * Whether a song that cannot be played for an account restriction or an unknown reason counts down to
 * a skip, like a taken-down one (services/onlineMusic/failure/onlineFailureCase). Off unless asked for.
 */
export const AUTO_SKIP_UNPLAYABLE_KEY = 'folia_auto_skip_unplayable';

/**
 * 「一轮不重复」：打乱队列、合集与歌手页的随机播放按轮洗，一轮里听过的歌排到后面，列表循环时整轮听完自动重洗
 * （components/app/playback/shuffle）。关着时洗牌与原来一样。默认关。
 */
export const SHUFFLE_ROUND_NO_REPEAT_KEY = 'folia_shuffle_round_no_repeat';

/** Gigabytes of cached audio to keep. Zero is the listener asking for no ceiling at all. */
export const DEFAULT_MEDIA_CACHE_LIMIT_GB = 5;

export type AudioQuality = AudioQualityPreference;

export const resolveStoredAudioQuality = (saved: string | null): AudioQuality => (
    saved === 'standard' || saved === 'ultra' || saved === 'lossless' || saved === 'hires' ? saved : 'high'
);

/**
 * Reads the media cache toggle, honouring the key its own setter used to write to.
 *
 * The setter wrote a bare 'enable_media_cache' while startup read the folia-prefixed key, so the
 * setting silently reverted to off on every restart. Anyone who switched it on has their real
 * preference sitting under the legacy key, and simply correcting the setter would throw that
 * away once more - so read it as a fallback and promote it to the canonical key.
 */
export const readStoredEnableMediaCache = (): boolean => {
    if (typeof window === 'undefined') {
        return false;
    }

    const canonical = localStorage.getItem(ENABLE_MEDIA_CACHE_KEY);
    if (canonical !== null) {
        return canonical === 'true';
    }

    const legacy = localStorage.getItem(LEGACY_ENABLE_MEDIA_CACHE_KEY);
    if (legacy === null) {
        return false;
    }

    localStorage.setItem(ENABLE_MEDIA_CACHE_KEY, legacy);
    return legacy === 'true';
};

export const readStoredMediaCacheLimitGb = (): number => {
    if (typeof window === 'undefined') {
        return DEFAULT_MEDIA_CACHE_LIMIT_GB;
    }

    const saved = localStorage.getItem(MEDIA_CACHE_LIMIT_GB_KEY);
    const parsed = saved === null ? NaN : Number(saved);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MEDIA_CACHE_LIMIT_GB;
};

const readStoredAudioQuality = (): AudioQuality => {
    if (typeof window === 'undefined') {
        return 'high';
    }

    const saved = localStorage.getItem('default_audio_quality');
    const quality = resolveStoredAudioQuality(saved);
    if (saved === 'exhigh') {
        localStorage.setItem('default_audio_quality', 'high');
    }
    return quality;
};

const readStoredQueueAddBehavior = (): QueueAddBehavior => {
    if (typeof window === 'undefined') {
        return 'append';
    }

    const saved = localStorage.getItem('queue_add_behavior');
    return saved === 'next' ? 'next' : 'append';
};

const readStoredAudioOutputDeviceId = (): string => {
    if (typeof window === 'undefined') {
        return '';
    }

    return localStorage.getItem('audio_output_device_id') ?? '';
};

const readStoredLoopMode = (): 'off' | 'all' | 'one' => {
    if (typeof window === 'undefined') {
        return 'off';
    }

    const saved = localStorage.getItem('player_loop_mode');
    return saved === 'all' || saved === 'one' ? saved : 'off';
};

const readStoredVolume = () => {
    if (typeof window === 'undefined') {
        return 1;
    }

    const saved = localStorage.getItem('player_volume');
    const parsed = saved !== null ? parseFloat(saved) : 1;
    return Number.isFinite(parsed) ? parsed : 1;
};

export type AudioSettingsState = {
    audioQuality: AudioQuality;
    enableMediaCache: boolean;
    /** Gigabytes of cached audio to keep before the oldest is dropped. Zero means no ceiling. */
    mediaCacheLimitGb: number;
    queueAddBehavior: QueueAddBehavior;
    /** Whether entering the app starts the restored session by itself. Off unless asked for. */
    autoPlayOnLaunch: boolean;
    /** Electron-only recovery for local and Navidrome formats Chromium cannot decode. */
    enableTranscodeFallback: boolean;
    /** Report finished plays of online NetEase tracks to the signed-in account. Off by default. */
    /**
     * Whether finished plays are reported to the account, by source id (off where not set). Read it with
     * isPlaybackReportEnabled, which reads a source's stored setting the first time it is asked for.
     */
    playbackReportEnabled: Readonly<Record<string, boolean>>;
    /** Short fade when pausing and resuming instead of cutting the sound. On by default. */
    playbackFadeEnabled: boolean;
    /** Count down to a skip when a song is restricted or fails for an unknown reason. Off by default. */
    autoSkipUnplayable: boolean;
    /** Shuffle in rounds: songs heard this round go after the rest; a finished round reshuffles under list loop. Off by default. */
    shuffleRoundNoRepeat: boolean;
    audioOutputDeviceId: string;
    volume: number;
    isMuted: boolean;
    loopMode: 'off' | 'all' | 'one';
    setAudioQuality: (quality: AudioQuality) => void;
    handleToggleMediaCache: (enable: boolean) => void;
    handleSetMediaCacheLimitGb: (gigabytes: number) => void;
    handleSetQueueAddBehavior: (behavior: QueueAddBehavior) => void;
    handleToggleAutoPlayOnLaunch: (enable: boolean) => void;
    handleToggleTranscodeFallback: (enable: boolean) => void;
    handleSetPlaybackReport: (providerId: string, enable: boolean) => void;
    handleTogglePlaybackFade: (enable: boolean) => void;
    handleToggleAutoSkipUnplayable: (enable: boolean) => void;
    handleToggleShuffleRoundNoRepeat: (enable: boolean) => void;
    handleSetAudioOutputDeviceId: (deviceId: string) => void;
    handleSetVolume: (val: number) => void;
    /** Sets the mute switch; the same value is a no-op. */
    handleSetMuted: (muted: boolean) => void;
    handleToggleMute: () => void;
    /** Sets the repeat mode and toasts it like the repeat button; the mode already in effect is a no-op. */
    handleSetLoopMode: (mode: 'off' | 'all' | 'one') => void;
    /** Steps the repeat button once; inside Personal FM the cycle skips loop-all, which has nothing to go round to there. */
    handleToggleLoopMode: (isFmMode?: boolean) => void;
};

export const useAudioSettingsStore = create<AudioSettingsState>((set, get) => ({
    audioQuality: readStoredAudioQuality(),
    enableMediaCache: readStoredEnableMediaCache(),
    mediaCacheLimitGb: readStoredMediaCacheLimitGb(),
    queueAddBehavior: readStoredQueueAddBehavior(),
    autoPlayOnLaunch: getStoredBoolean(AUTO_PLAY_ON_LAUNCH_KEY, false),
    enableTranscodeFallback: getStoredBoolean(
        ENABLE_TRANSCODE_FALLBACK_KEY,
        typeof window !== 'undefined' && Boolean(window.electron?.requestTranscodeFallback),
    ),
    // Off unless asked for: it writes to the listener's music account, so it is never a default.
    // The source with an old key (LEGACY_PLAYBACK_REPORT_KEYS) is read at start; any other when first asked for.
    playbackReportEnabled: { netease: getStoredBoolean(NETEASE_SCROBBLE_KEY, false) },
    playbackFadeEnabled: getStoredBoolean(PLAYBACK_FADE_KEY, true),
    // Off unless asked for: skipping a song the listener picked is not something to do by default.
    autoSkipUnplayable: getStoredBoolean(AUTO_SKIP_UNPLAYABLE_KEY, false),
    shuffleRoundNoRepeat: getStoredBoolean(SHUFFLE_ROUND_NO_REPEAT_KEY, false),
    audioOutputDeviceId: readStoredAudioOutputDeviceId(),
    volume: readStoredVolume(),
    isMuted: getStoredBoolean('player_is_muted', false),
    loopMode: readStoredLoopMode(),
    setAudioQuality: (quality) => {
        if (typeof window !== 'undefined') {
            localStorage.setItem('default_audio_quality', quality);
        }
        set({ audioQuality: quality });
    },
    handleToggleMediaCache: (enable) => {
        setStoredBoolean(ENABLE_MEDIA_CACHE_KEY, enable);
        set({ enableMediaCache: enable });
    },
    handleSetMediaCacheLimitGb: (gigabytes) => {
        const next = Number.isFinite(gigabytes) && gigabytes >= 0 ? gigabytes : DEFAULT_MEDIA_CACHE_LIMIT_GB;
        if (typeof window !== 'undefined') {
            localStorage.setItem(MEDIA_CACHE_LIMIT_GB_KEY, String(next));
        }
        set({ mediaCacheLimitGb: next });
    },
    handleSetQueueAddBehavior: (behavior) => {
        if (typeof window !== 'undefined') {
            localStorage.setItem('queue_add_behavior', behavior);
        }
        set({ queueAddBehavior: behavior });
        setStatusMessage({
            type: 'info',
            text: i18n.t('notifications.' + (behavior === 'next' ? 'queueInsertNext' : 'queueAppend')),
        });
    },
    handleToggleAutoPlayOnLaunch: (enable) => {
        setStoredBoolean(AUTO_PLAY_ON_LAUNCH_KEY, enable);
        set({ autoPlayOnLaunch: enable });
        setStatusMessage({
            type: 'info',
            text: i18n.t('notifications.' + (enable ? 'autoPlayOnLaunchOn' : 'autoPlayOnLaunchOff')),
        });
    },
    handleToggleTranscodeFallback: (enable) => {
        setStoredBoolean(ENABLE_TRANSCODE_FALLBACK_KEY, enable);
        set({ enableTranscodeFallback: enable });
    },
    handleSetPlaybackReport: (providerId, enable) => {
        writeStoredPlaybackReport(providerId, enable);
        set(state => ({ playbackReportEnabled: { ...state.playbackReportEnabled, [providerId]: enable } }));
    },
    handleTogglePlaybackFade: (enable) => {
        setStoredBoolean(PLAYBACK_FADE_KEY, enable);
        set({ playbackFadeEnabled: enable });
    },
    handleToggleAutoSkipUnplayable: (enable) => {
        setStoredBoolean(AUTO_SKIP_UNPLAYABLE_KEY, enable);
        set({ autoSkipUnplayable: enable });
    },
    handleToggleShuffleRoundNoRepeat: (enable) => {
        setStoredBoolean(SHUFFLE_ROUND_NO_REPEAT_KEY, enable);
        set({ shuffleRoundNoRepeat: enable });
    },
    handleSetAudioOutputDeviceId: (deviceId) => {
        set({ audioOutputDeviceId: deviceId });
        if (typeof window === 'undefined') {
            return;
        }

        if (deviceId) {
            localStorage.setItem('audio_output_device_id', deviceId);
        } else {
            localStorage.removeItem('audio_output_device_id');
        }
    },
    handleSetVolume: (val) => {
        if (typeof window !== 'undefined') {
            localStorage.setItem('player_volume', String(val));
        }
        // 静音中把音量调到 0 以上就是解除静音（和键盘音量键、命令面板的音量加减同一条规矩）：
        // 不然静音里拖音量条，音量记上去了 isMuted 还在，输出按 getTargetPlaybackVolume 仍是 0，
        // 界面显示静音、滑杆回弹，预览留下的 gain 却让声音真的在放。
        // 音量变化和解除静音要落在同一次 set 里：订阅方（folium 的 hostEvents）是同步派发的，
        // 分两次 set 会让模组收到一个从未存在过的中间状态（旧音量 + 已解除静音）。
        if (val > 0 && get().isMuted) {
            setStoredBoolean('player_is_muted', false);
            set({ volume: val, isMuted: false });
            return;
        }
        set({ volume: val });
    },
    // The toggles below delegate to these setters, so persistence and the toast live in one place
    // (Folium's playback.setMuted / setLoopMode call the setters directly).
    handleSetMuted: (muted) => {
        if (muted === get().isMuted) {
            return;
        }
        setStoredBoolean('player_is_muted', muted);
        set({ isMuted: muted });
    },
    handleToggleMute: () => {
        get().handleSetMuted(!get().isMuted);
    },
    handleSetLoopMode: (mode) => {
        if (mode === get().loopMode) {
            return;
        }
        if (typeof window !== 'undefined') {
            localStorage.setItem('player_loop_mode', mode);
        }
        set({ loopMode: mode });
        const loopModeKey = mode === 'off' ? 'loopOff' : mode === 'one' ? 'loopOne' : 'loopAll';
        setStatusMessage({
            type: 'success',
            text: i18n.t(`player.${loopModeKey}`),
            nonce: Date.now(),
        });
    },
    handleToggleLoopMode: (isFmMode = false) => {
        get().handleSetLoopMode(nextLoopMode(get().loopMode, isFmMode));
    },
}));

/**
 * The AudioSettings half of the former settings snapshot, for the surfaces that
 * legitimately edit this whole domain at once. Ordinary consumers select one field instead.
 */
export const selectAudioSettingsSnapshot = (state: AudioSettingsState) => ({
    audioQuality: state.audioQuality,
    enableMediaCache: state.enableMediaCache,
    mediaCacheLimitGb: state.mediaCacheLimitGb,
    queueAddBehavior: state.queueAddBehavior,
    autoPlayOnLaunch: state.autoPlayOnLaunch,
    enableTranscodeFallback: state.enableTranscodeFallback,
    playbackReportEnabled: state.playbackReportEnabled,
    playbackFadeEnabled: state.playbackFadeEnabled,
    autoSkipUnplayable: state.autoSkipUnplayable,
    shuffleRoundNoRepeat: state.shuffleRoundNoRepeat,
    audioOutputDeviceId: state.audioOutputDeviceId,
    volume: state.volume,
    isMuted: state.isMuted,
    loopMode: state.loopMode,
    setAudioQuality: state.setAudioQuality,
    handleToggleMediaCache: state.handleToggleMediaCache,
    handleSetMediaCacheLimitGb: state.handleSetMediaCacheLimitGb,
    handleSetQueueAddBehavior: state.handleSetQueueAddBehavior,
    handleToggleAutoPlayOnLaunch: state.handleToggleAutoPlayOnLaunch,
    handleToggleTranscodeFallback: state.handleToggleTranscodeFallback,
    handleSetPlaybackReport: state.handleSetPlaybackReport,
    handleTogglePlaybackFade: state.handleTogglePlaybackFade,
    handleToggleAutoSkipUnplayable: state.handleToggleAutoSkipUnplayable,
    handleToggleShuffleRoundNoRepeat: state.handleToggleShuffleRoundNoRepeat,
    handleSetAudioOutputDeviceId: state.handleSetAudioOutputDeviceId,
    handleSetVolume: state.handleSetVolume,
    handleToggleMute: state.handleToggleMute,
    handleToggleLoopMode: state.handleToggleLoopMode,
});

// Module-level handles for the assembly layer; actions need no subscription, so importing them
// where they are used keeps App.tsx out of the chain (see setStatusMessage).
export const handleSetVolume = (val: number) => useAudioSettingsStore.getState().handleSetVolume(val);
export const handleToggleMute = () => useAudioSettingsStore.getState().handleToggleMute();
export const setAudioQuality = (quality: AudioQuality) => useAudioSettingsStore.getState().setAudioQuality(quality);

/** Whether finished plays of `providerId`'s songs are reported to its account; a source not asked about yet is read from storage. */
export const isPlaybackReportEnabled = (state: Pick<AudioSettingsState, 'playbackReportEnabled'>, providerId: string | null | undefined): boolean => {
    if (!providerId) return false;
    return state.playbackReportEnabled[providerId] ?? readStoredPlaybackReport(providerId);
};
