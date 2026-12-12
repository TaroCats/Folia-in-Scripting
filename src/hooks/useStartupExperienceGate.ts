import { useCallback, useEffect, useState } from 'react';
import { USER_GUIDE_AUTO_OPEN_VERSION } from '../components/modal/userGuideContent';
import { skipsStartupExperience } from '../dev/devLaunchFlags';
import { hasOnboardingLibrarySuiteChoice } from '../library/app/librarySuiteChoice';
import { useLibrarySuiteStore } from '../library/core/suite/useLibrarySuiteStore';
import { useSearchNavigationStore } from '../stores/useSearchNavigationStore';
import { usePlayerChromeSettingsStore } from '../stores/usePlayerChromeSettingsStore';
import { requestPlaybackEntryViewPrompt, usePlaybackEntryViewStore } from '../stores/usePlaybackEntryViewStore';
import { loadSourcesOnboarding, useSourcesOnboardingStore } from '../components/modal/playback-entry-view/sourcesOnboarding';
import { useSettingsModalStore } from '../stores/useSettingsModalStore';
import { loadLocalFolderAccessCheck, openLocalFolderAccessPrompt, useLocalFolderAccessStore } from '../components/local-folder-access/localFolderAccessCheck';
import { loadQishuiRetiredNotice, openQishuiRetiredPrompt, useQishuiRetiredStore } from '../components/qishui-retired/qishuiRetiredNotice';

// src/hooks/useStartupExperienceGate.ts

const LAST_SEEN_RELEASE_NOTES_VERSION_STORAGE_KEY = 'folia_last_seen_guide_version';

/**
 * Scripting 内置 WebView（Folia App）首启标记。内置模式下不弹更新说明和「资料库 / 播放界面」选择，
 * 直接采用 Bravais 资料库 + 可视化播放器（player）；这些默认值只落盘一次，用户日后仍可在设置里改。
 */
const EMBEDDED_STARTUP_DEFAULTS_KEY = 'folia_embedded_startup_defaults';

/**
 * 是否运行 Scripting 内置 WebView。与 services/appCacheBridge.ts、services/scriptingNativePlayer.ts
 * 的原生模式判断一致，独立于 import.meta.env.DEV，生产构建同样成立。
 */
const isEmbeddedAppWebView = (): boolean => (
    typeof window !== 'undefined'
    && (window as unknown as { __foliaNativeMode?: boolean }).__foliaNativeMode === true
);

export type StartupExperienceStep = 'release-notes' | 'playback-entry-view' | 'local-folder-access' | 'qishui-retired' | null;

type StartupExperienceState = {
    isCurrentRelease: boolean;
    /**
     * This release's startup sequence is done: the release notes were read and the entry-view choice answered.
     * (The Ponder gate was removed from the sequence in the local embedded build.)
     */
    hasFinishedThisRelease: boolean;
    hasSeenReleaseNotes: boolean;
    isReleaseNotesOpen: boolean;
    hasChosenPlaybackEntryView: boolean;
    /**
     * The library-interface page is still owed (both suites exist and it has never been shown). Unlike everything
     * else here it is not gated by the release: everyone is asked once (2026-10-10), whatever version they are on.
     */
    needsLibrarySuitePrompt: boolean;
    /**
     * The sources page is still owed (Folium 2.0 plan §5.3): the main process gave this fresh profile 'pending' and
     * it has not been answered. Like the library-interface page it is not gated by the release.
     */
    needsSourcesPrompt: boolean;
    isPlaybackEntryViewPromptOpen: boolean;
    isPonderOnboardingOpen: boolean;
    /**
     * Imported folders can no longer be reached and the one-time page asking for them again is still owed
     * (localFolderAccessCheck.ts). Not gated by the release: it is the last step whenever it is owed.
     */
    needsLocalFolderAccessPrompt: boolean;
    isLocalFolderAccessPromptOpen: boolean;
    /** Whether the folders are still being checked (a page may yet be owed): what comes after it waits. */
    isLocalFolderAccessPending: boolean;
    /**
     * The one-time notice that the built-in Qishui source was removed is owed: a Qishui sign-in is saved on this
     * computer (qishuiRetiredNotice.ts). Not gated by the release: shown after everything else, once.
     */
    needsQishuiRetiredPrompt: boolean;
    isQishuiRetiredPromptOpen: boolean;
};

/** Chooses the next blocking surface while ensuring that two startup dialogs never overlap. */
export const resolveStartupExperienceStep = ({
    isCurrentRelease,
    hasFinishedThisRelease,
    hasSeenReleaseNotes,
    isReleaseNotesOpen,
    hasChosenPlaybackEntryView,
    needsLibrarySuitePrompt,
    needsSourcesPrompt,
    isPlaybackEntryViewPromptOpen,
    isPonderOnboardingOpen,
    needsLocalFolderAccessPrompt,
    isLocalFolderAccessPromptOpen,
    isLocalFolderAccessPending,
    needsQishuiRetiredPrompt,
    isQishuiRetiredPromptOpen,
}: StartupExperienceState): StartupExperienceStep => {
    if (isReleaseNotesOpen || isPlaybackEntryViewPromptOpen || isPonderOnboardingOpen || isLocalFolderAccessPromptOpen || isQishuiRetiredPromptOpen) {
        return null;
    }
    // The release sequence (notes, the playback choice, the Ponder gate) only runs on the release that auto-opens
    // it, and not again once finished. Release notes are per version; the playback choice and the Ponder gate are
    // once per install, so having finished Ponder must not suppress a later release's notes.
    const releaseDue = isCurrentRelease && !hasFinishedThisRelease;
    if (releaseDue && !hasSeenReleaseNotes) {
        return 'release-notes';
    }
    // The library-interface page is owed once to every install, the sources page once to a fresh profile, both
    // outside the release gate.
    if ((releaseDue && !hasChosenPlaybackEntryView) || needsLibrarySuitePrompt || needsSourcesPrompt) {
        return 'playback-entry-view';
    }
    if (needsLocalFolderAccessPrompt) return 'local-folder-access';
    return needsQishuiRetiredPrompt && !isLocalFolderAccessPending ? 'qishui-retired' : null;
};

const readLastSeenReleaseNotesVersion = (): string | null => (
    typeof window === 'undefined'
        ? null
        : localStorage.getItem(LAST_SEEN_RELEASE_NOTES_VERSION_STORAGE_KEY)
);

/**
 * Runs the first-launch sequence: release notes, the choice prompt (the sources a fresh profile uses, library
 * interface, then playback destination), then the Ponder shortcut gate, then the one-time page asking again for
 * imported folders that can no longer be reached, and last (once that check has answered) the one-time notice that
 * the built-in Qishui source was removed. The prompt is gated by the playback
 * choice alone, so installs that answered the older single-page prompt are not asked again.
 */
export const useStartupExperienceGate = () => {
    const isPonderOnboardingOpen = useSettingsModalStore(state => state.isUserGuideModalOpen);
    const hasChosenPlaybackEntryView = usePlaybackEntryViewStore(state => state.hasChosenPlaybackEntryView);
    const hasSeenLibrarySuitePrompt = usePlaybackEntryViewStore(state => state.hasSeenLibrarySuitePrompt);
    const needsLibrarySuitePrompt = hasOnboardingLibrarySuiteChoice() && !hasSeenLibrarySuitePrompt;
    const isPlaybackEntryViewPromptOpen = usePlaybackEntryViewStore(state => state.isPlaybackEntryViewPromptOpen);
    const sourcesOnboardingStatus = useSourcesOnboardingStore(state => state.status);
    const needsSourcesPrompt = sourcesOnboardingStatus === 'owed';
    const needsLocalFolderAccessPrompt = useLocalFolderAccessStore(state => state.status === 'owed');
    const isLocalFolderAccessPromptOpen = useLocalFolderAccessStore(state => state.isOpen);
    const isLocalFolderAccessPending = useLocalFolderAccessStore(state => state.status === 'unknown');
    const needsQishuiRetiredPrompt = useQishuiRetiredStore(state => state.status === 'owed');
    const isQishuiRetiredPromptOpen = useQishuiRetiredStore(state => state.isOpen);
    const [lastSeenReleaseNotesVersion, setLastSeenReleaseNotesVersion] = useState(readLastSeenReleaseNotesVersion);
    const [isReleaseNotesOpen, setIsReleaseNotesOpen] = useState(false);
    const appVersion = typeof __APP_VERSION__ === 'undefined' ? null : __APP_VERSION__;

    const isEmbedded = isEmbeddedAppWebView();

    // Dev shortcut (devLaunchFlags.ts): nothing opens and nothing is marked seen, so turning it off brings the sequence back.
    // Scripting embedded WebView: the release notes and the library / playback choice are skipped entirely — Bravais
    // and the visualizer are applied as explicit defaults below. Functional one-time prompts (missing imported
    // folders, retired Qishui) are still resolved normally.
    const nextStep = skipsStartupExperience ? null : resolveStartupExperienceStep({
        isCurrentRelease: isEmbedded ? false : Boolean(appVersion && USER_GUIDE_AUTO_OPEN_VERSION === appVersion),
        // The Ponder gate was removed from the startup sequence (the local embedded build has no
        // tutorial host). The release sequence is now considered done once release notes were read
        // and the playback-entry choice was answered.
        hasFinishedThisRelease: Boolean(appVersion && lastSeenReleaseNotesVersion === appVersion && hasChosenPlaybackEntryView),
        hasSeenReleaseNotes: isEmbedded ? true : Boolean(appVersion && lastSeenReleaseNotesVersion === appVersion),
        isReleaseNotesOpen,
        hasChosenPlaybackEntryView: isEmbedded ? true : hasChosenPlaybackEntryView,
        needsLibrarySuitePrompt: isEmbedded ? false : needsLibrarySuitePrompt,
        needsSourcesPrompt: isEmbedded ? false : needsSourcesPrompt,
        isPlaybackEntryViewPromptOpen,
        isPonderOnboardingOpen,
        needsLocalFolderAccessPrompt,
        isLocalFolderAccessPromptOpen,
        isLocalFolderAccessPending,
        needsQishuiRetiredPrompt,
        isQishuiRetiredPromptOpen,
    });

    // Scripting embedded WebView: apply the startup defaults once and mark every skipped question as answered.
    // The stores are created at module load (before this effect), so update both localStorage and the in-memory
    // store to avoid a window where a prompt could still be considered owed. Only the first launch is touched —
    // once the marker exists, a listener's later choices in Settings are left alone.
    useEffect(() => {
        if (!isEmbedded) return;
        try {
            if (localStorage.getItem(EMBEDDED_STARTUP_DEFAULTS_KEY)) return;
        } catch {
            // Storage unavailable: still apply in-memory defaults, just do not persist the marker.
        }
        useLibrarySuiteStore.getState().setSuite('bravais');
        usePlaybackEntryViewStore.getState().setPlaybackEntryView('player');
        // Land the library on the Navidrome tab instead of the default online "playlist" tab.
        useSearchNavigationStore.getState().setHomeViewTab('navidrome');
        // The visualizer page draws its artwork on a transparent background inside the embedded WebView.
        usePlayerChromeSettingsStore.getState().setTransparentPlayerBackgroundFromSystem(true);
        // Records library_suite_prompt_seen and retires the combined prompt.
        usePlaybackEntryViewStore.getState().closePlaybackEntryViewPrompt();
        if (appVersion) {
            try {
                localStorage.setItem(LAST_SEEN_RELEASE_NOTES_VERSION_STORAGE_KEY, appVersion);
            } catch {
                // Ignore storage failures in the embedded WebView.
            }
            setLastSeenReleaseNotesVersion(appVersion);
        }
        try {
            localStorage.setItem(EMBEDDED_STARTUP_DEFAULTS_KEY, 'true');
        } catch {
            // Ignore storage failures in the embedded WebView.
        }
    }, [isEmbedded, appVersion]);

    // Whether a fresh profile owes the sources page, asked of the main process once (the web build: never). Not
    // asked under the dev shortcut: nothing opens and nothing is recorded, so a fresh profile runs no source until
    // one is switched in "Settings → Sources" (which counts as the answer).
    useEffect(() => {
        if (!skipsStartupExperience) {
            void loadSourcesOnboarding();
            void loadLocalFolderAccessCheck();
            void loadQishuiRetiredNotice();
        }
    }, []);

    useEffect(() => {
        if (nextStep === 'release-notes') {
            setIsReleaseNotesOpen(true);
        } else if (nextStep === 'playback-entry-view') {
            // The prompt's pages are fixed when it opens: it waits for the main process's word on the sources page.
            if (sourcesOnboardingStatus === 'unknown') return;
            requestPlaybackEntryViewPrompt({
                withSources: sourcesOnboardingStatus === 'owed',
                withLibrarySuite: hasOnboardingLibrarySuiteChoice(),
            });
        } else if (nextStep === 'local-folder-access') {
            openLocalFolderAccessPrompt();
        } else if (nextStep === 'qishui-retired') {
            openQishuiRetiredPrompt();
        }
    }, [nextStep, sourcesOnboardingStatus]);

    const closeReleaseNotes = useCallback(() => {
        if (appVersion) {
            localStorage.setItem(LAST_SEEN_RELEASE_NOTES_VERSION_STORAGE_KEY, appVersion);
            setLastSeenReleaseNotesVersion(appVersion);
        }
        setIsReleaseNotesOpen(false);
    }, [appVersion]);

    return { isReleaseNotesOpen, closeReleaseNotes };
};
