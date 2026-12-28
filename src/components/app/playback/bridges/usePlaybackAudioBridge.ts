import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { PlayerState } from '../../../../types';
import type { ReplayGainInfo, ReplayGainMode, SongResult, StatusMessage } from '../../../../types';
import type { LocalSong } from '../../../../types';
import { resolveNavidromePlaybackCarrier } from '../../../../utils/appPlaybackGuards';
import { calculateReplayGain } from '../../../../utils/replayGain';
import { buildPlaybackGraph } from '../../../../services/playbackGraph';
import { cachePlayedTrackAssets } from '../../../../services/playedTrackCache';
import { registerPlaybackFadeGraph } from '../../../../services/playbackFade';
import { registerRoomSlot } from '../../../../services/sceneSound/roomStage';
import { applySavedAudioOutputToContext } from '../../../../services/audioOutputSink';
import { rampGain, type AutomixDeckChain } from '../../../../services/automix/crossfadeGraph';
import { onTrackProfile } from '../../../../services/automix/profileService';
import { onPlayWrapped } from '../../../../services/volumeBalance/balanceMeter';
import { createBalancePlay } from '../../../../services/volumeBalance/balancePlay';
import { onBalanceRecord } from '../../../../services/volumeBalance/balanceRecords';
import { setStatusMessage as setStatusMsg } from '../../../../stores/useStatusMessageStore';
import { useAudioSettingsStore } from '../../../../stores/useAudioSettingsStore';
import { setPlayerState, setReplayGainAppliedDb, setReplayGainEstimated } from '../../../../stores/usePlaybackStore';
import { useTranslation } from 'react-i18next';
import { usePlaybackStore } from '../../../../stores/usePlaybackStore';
import { currentTime } from '../../../../stores/motionSignals';
import { getPlaybackSongKey } from '../../../../utils/appPlaybackGuards';
import { getSongAlbumLabel, getSongArtistLabel } from '../../../../services/onlineMusic/songMetadata';
import {
    isAppQueueCurrentLoaded,
    isScriptingNativeMode,
    isScriptingRoute,
    loadScriptingTrack,
    scriptingTransport,
} from '../../../../services/scriptingNativePlayer';

// src/components/app/playback/bridges/usePlaybackAudioBridge.ts

type UsePlaybackAudioBridgeParams = {

    audioRef: RefObject<HTMLAudioElement | null>;
    localSongs: LocalSong[];
    isLyricsLoading: boolean;
    shouldAutoPlayRef: MutableRefObject<boolean>;
    audioContextRef: MutableRefObject<AudioContext | null>;
    analyserRef: MutableRefObject<AnalyserNode | null>;
    gainNodeRef: MutableRefObject<GainNode | null>;
    /** Wires both automix decks into the shared mix point. Returns false if a deck is missing. */
    connectDecks: (context: AudioContext, output: AudioNode) => boolean;
    /** The deck the app is currently listening through, for per-track loudness compensation. */
    getActiveChain: () => AutomixDeckChain | null;
    /** Set when a pause interrupted an armed transition; suppresses exactly one autoplay. */
    suppressAutoplayRef: MutableRefObject<boolean>;
    /** True while automix has the next track loaded but its blend is not due to start yet. */
    isAutoplayHeld: boolean;
    syncOutputGain: (targetVolume: number, smoothing?: number) => void;
    getTargetPlaybackVolume: () => number;
    getCoverUrl: () => string | null;
    /** Whether an automix blend can be heard now; balance decisions use it to avoid mid-blend gain changes. */
    isTransitionAudible?: () => boolean;
};
/** How often 智能平衡 looks again at a playing song: its deck's meter, a blend that ended. */
const BALANCE_POLL_MS = 500;

// Bridges audio element setup, autoplay, replay gain, and media caching.
export function usePlaybackAudioBridge({
    audioRef,
    localSongs,
    isLyricsLoading,
    shouldAutoPlayRef,
    audioContextRef,
    analyserRef,
    gainNodeRef,
    connectDecks,
    getActiveChain,
    suppressAutoplayRef,
    isAutoplayHeld,
    syncOutputGain,
    getTargetPlaybackVolume,
    getCoverUrl,
    isTransitionAudible,
}: UsePlaybackAudioBridgeParams) {
    // Read here rather than passed in: all store fields or i18n.
    const { t } = useTranslation();
    const audioSrc = usePlaybackStore(state => state.audioSrc);
    const currentSong = usePlaybackStore(state => state.currentSong);
    const replayGainMode = usePlaybackStore(state => state.replayGainMode);
    const enableMediaCache = useAudioSettingsStore(state => state.enableMediaCache);

    const previousAudioSrcRef = useRef<string | null>(null);
    const replayGainLogSignatureRef = useRef<string | null>(null);
    const balancePlayRef = useRef<ReturnType<typeof createBalancePlay> | null>(null);
    balancePlayRef.current ??= createBalancePlay();
    const isTransitionAudibleRef = useRef(isTransitionAudible);
    // Written in an effect, not while rendering.
    useEffect(() => {
        isTransitionAudibleRef.current = isTransitionAudible;
    }, [isTransitionAudible]);

    // Recalculates source-specific gain after the audio graph or playback settings become ready.
    const applyReplayGain = useCallback(() => {
        // The native route has no Web Audio graph for gain to live in: AVPlayer owns output.
        if (isScriptingRoute()) return;
        if (!currentSong || !gainNodeRef.current || !audioContextRef.current) return;

        let replayGainInfo: ReplayGainInfo | undefined;
        const localSongId = (currentSong as SongResult & { localRef?: { songId: string } }).localRef?.songId;
        const localData = localSongId ? localSongs.find(song => song.id === localSongId) : undefined;
        if ((currentSong as SongResult & { isLocal?: boolean }).isLocal && localData) {
            replayGainInfo = {
                trackGain: typeof localData.replayGainTrackGain === 'number'
                    ? localData.replayGainTrackGain
                    : localData.replayGain,
                trackPeak: localData.replayGainTrackPeak,
                albumGain: localData.replayGainAlbumGain,
                albumPeak: localData.replayGainAlbumPeak,
            };
        }

        const navidromeSong = resolveNavidromePlaybackCarrier(currentSong);
        const navidromeReplayGain = navidromeSong?.navidromeData.replayGain;
        if (navidromeReplayGain) {
            replayGainInfo = navidromeReplayGain;
        }

        if (currentSong.sourceRef?.kind === 'online') {
            replayGainInfo = currentSong.replayGain;
        }

        try {
            // Onto the deck rather than the shared output: loudness compensation is a per-track
            // value, so during a blend the two decks legitimately need different ones.
            const activeChain = getActiveChain();
            // 智能平衡 decides per play, from what it knows of the song (services/volumeBalance).
            if (replayGainMode === 'auto') {
                const applied = balancePlayRef.current!.apply({
                    song: currentSong,
                    info: replayGainInfo,
                    chain: activeChain,
                    context: audioContextRef.current,
                    transitionAudible: isTransitionAudibleRef.current?.() ?? false,
                });
                // With no deck to take it nothing is applied, and the last song's figure must not stay shown.
                setReplayGainAppliedDb(applied?.gainDb ?? 0);
                setReplayGainEstimated(applied?.estimated ?? false);
                return;
            }
            balancePlayRef.current!.reset();
            setReplayGainEstimated(false);
            const calculation = calculateReplayGain(replayGainInfo, replayGainMode);
            if (activeChain) {
                rampGain(audioContextRef.current, activeChain.replayGain, calculation.linearGain, 0.1);
                setReplayGainAppliedDb(calculation.effectiveGainDb);
            }

            const replayGainLogSignature = JSON.stringify({
                songId: currentSong.id,
                mode: replayGainMode,
                raw: calculation.gainDb,
                effective: calculation.effectiveGainDb,
                peak: calculation.peak ?? null,
            });

            if (replayGainLogSignatureRef.current !== replayGainLogSignature) {
                replayGainLogSignatureRef.current = replayGainLogSignature;
                console.log(`[AudioContext] ReplayGain mode=${replayGainMode} gain=${calculation.effectiveGainDb}dB (raw=${calculation.gainDb}dB, peak=${calculation.peak ?? 'n/a'}, linear=${calculation.linearGain.toFixed(2)})`);
            }
        } catch (error) {
            console.warn('[AudioContext] Failed to apply ReplayGain', error);
        }
    }, [audioContextRef, currentSong, gainNodeRef, getActiveChain, localSongs, replayGainMode]);

    const setupAudioAnalyzer = useCallback(() => {
        // On the native route the <audio> element never sounds: building a Web Audio graph here
        // would create a second, silent analyser and misleading "playing" state. The app owns audio.
        if (isScriptingRoute()) return;
        // The context is the sentinel, not the source node: a deck that failed to connect must
        // not let this run twice, because createMediaElementSource throws on a second call.
        if (!audioRef.current || audioContextRef.current) return;
        try {
            try {
                const nav = navigator as Navigator & { audioSession?: { type: string } };
                if (nav.audioSession) nav.audioSession.type = 'playback';
            } catch { /* audioSession unsupported */ }
            const AudioContextClass = window.AudioContext || (window as Window & typeof globalThis & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
            const ctx = new AudioContextClass();
            audioContextRef.current = ctx;
            void applySavedAudioOutputToContext(ctx, useAudioSettingsStore.getState().audioOutputDeviceId);

            const analyser = ctx.createAnalyser();
            analyser.fftSize = 2048;
            analyser.smoothingTimeConstant = 0.6;
            analyserRef.current = analyser;

            const { gainNode, fadeNode, decksConnected } = buildPlaybackGraph({
                context: ctx,
                analyser,
                connectDecks,
            });
            gainNodeRef.current = gainNode;
            // Hands the transport its own fade node; until this runs (or if setup fails) pause and
            // resume see no graph and fall back to plain element pause/play.
            registerPlaybackFadeGraph({ context: ctx, gain: fadeNode });
            // Where a scene's room goes when one is shown with its sound on; nothing is wired until then.
            registerRoomSlot({ context: ctx, from: fadeNode, to: gainNode });
            if (!decksConnected) {
                console.warn('[AudioContext] Deck setup incomplete, automix will stay idle');
            }
            applyReplayGain();
            syncOutputGain(getTargetPlaybackVolume(), 0);
        } catch (error) {
            console.error('Audio Context Setup Failed:', error);
        }
    }, [analyserRef, applyReplayGain, audioContextRef, audioRef, connectDecks, gainNodeRef, getTargetPlaybackVolume, syncOutputGain]);

    /**
     * Writes a fully-played track's audio and cover into the media cache.
     *
     * Takes the song and its source explicitly rather than reading `currentSong`/`audioSrc`, because
     * the automix settle path caches the track that just faded OUT - and by then the app's own state
     * already names the track that arrived. `coverUrl` is passed for the currently-displayed track
     * (which may carry a user override); left undefined - the automix path - the cover is taken from
     * the song's own metadata instead.
     *
     * The writes themselves live in `cachePlayedTrackAssets`, which is where the audio and cover
     * conditions are kept apart from each other; this only adds the setting gate, which does not
     * belong in a service.
     */
    const cacheSongAssetsFor = useCallback(async (
        song: SongResult | null,
        src: string | null,
        coverUrl?: string | null,
    ) => {
        // On the native route the app writes `audio_<songKey>` into its own store when AVPlayer
        // reports `ended`. The page's <audio> never ends, so let this be a no-op: a second fetch
        // here would double the download and could write a different (un-tokenised) copy.
        if (isScriptingRoute()) return;
        if (!enableMediaCache) return;

        await cachePlayedTrackAssets(song, src, coverUrl);
    }, [enableMediaCache]);

    const cacheSongAssets = useCallback(
        () => cacheSongAssetsFor(currentSong, audioSrc, getCoverUrl()),
        [audioSrc, cacheSongAssetsFor, currentSong, getCoverUrl],
    );

    useEffect(() => {
        if (audioRef.current) {
            syncOutputGain(getTargetPlaybackVolume(), 0.015);
        }
        // The native engine has its own volume; the page's gain node is bypassed on that route.
        if (isScriptingRoute()) scriptingTransport('volume', getTargetPlaybackVolume());
    }, [audioRef, getTargetPlaybackVolume, syncOutputGain]);

    useEffect(() => {
        localStorage.setItem('local_replaygain_mode', replayGainMode);
    }, [replayGainMode]);

    useEffect(() => {
        applyReplayGain();
    }, [applyReplayGain]);

    // 智能平衡 looks again when a reading lands - a profile, the song's own record, the deck's meter once it
    // has heard enough - and when a blend ends; the rules decide whether a playing song may still move. A loop
    // come round is a new play, set at once rather than at the next poll.
    useEffect(() => {
        if (replayGainMode !== 'auto') return undefined;
        const offProfile = onTrackProfile(() => applyReplayGain());
        const offRecord = onBalanceRecord(() => applyReplayGain());
        const offWrap = onPlayWrapped(() => applyReplayGain());
        const timer = setInterval(() => applyReplayGain(), BALANCE_POLL_MS);
        return () => {
            offProfile();
            offRecord();
            offWrap();
            clearInterval(timer);
        };
    }, [applyReplayGain, replayGainMode]);

    useEffect(() => {
        // Opt-in native route: hand the resolved address to Scripting instead of loading it
        // into the Web Audio graph. The native engine starts playback on its own.
        if (audioSrc && isScriptingNativeMode() && currentSong) {
            if (previousAudioSrcRef.current === audioSrc) return;
            previousAudioSrcRef.current = audioSrc;
            // App owns the queue and already loaded this exact song through playAt(). Loading it
            // again from the page sends a second command with a different id namespace, which
            // makes native meta/title disagree with the queue row the UI renders.
            if (isAppQueueCurrentLoaded()) return;
            usePlaybackStore.getState().setPlaybackRoute('scripting');
            // Carry the real playback intent into the native engine. A boot-time session restore
            // leaves shouldAutoPlayRef false (autoPlayOnLaunch off): the track is preloaded but
            // stays paused. An explicit play/skip arms the ref, so that load starts sounding.
            // Without this the native load always auto-played, reopening the "starts by itself"
            // bug even though the App-side queue no longer posts a first load.
            const wantsPlay = shouldAutoPlayRef.current;
            // SongResult carries `name` / `artists[]` / `album: Album`, NOT `title` / `artist`.
            // Reading the wrong fields (previously via `as any`, which hid the type error) sent an
            // empty title+artist to the native engine; publishNativeNowPlaying then saw noTrack
            // and never wrote the lock-screen / Dynamic Island panel. Use the same metadata
            // helpers the Media Session bridge uses so the panel matches what the page displays.
            void loadScriptingTrack({
                id: getPlaybackSongKey(currentSong),
                src: audioSrc,
                title: currentSong.name || '',
                artist: getSongArtistLabel(currentSong),
                album: getSongAlbumLabel(currentSong),
                artwork: getCoverUrl() ?? undefined,
                position: currentTime.get(),
                autoplay: wantsPlay,
                fileName: (() => {
                    // Only used by loadLocalTrack for blob: sources, where AVPlayer needs an
                    // extension to infer the format. Derive it from the resolved address.
                    const fromSrc = audioSrc.split('?')[0];
                    const match = fromSrc.match(/\.([a-z0-9]{2,5})$/i);
                    const suffix = match ? match[1].toLowerCase() : 'mp3';
                    return `${currentSong.name || 'track'}.${suffix}`;
                })(),
            });
            return;
        }

        const audioElement = audioRef.current;
        if (!audioElement) {
            previousAudioSrcRef.current = audioSrc;
            return;
        }

        if (audioSrc && previousAudioSrcRef.current && previousAudioSrcRef.current !== audioSrc) {
            audioElement.pause();
            audioElement.load();
        }

        previousAudioSrcRef.current = audioSrc;
    }, [audioRef, audioSrc, currentSong, getCoverUrl]);

    useEffect(() => {
        // On the native route the source effect above already started the engine; touching the
        // element here would double the audio and re-arm the Web Audio graph we bypassed.
        if (isScriptingRoute()) return;
        if (audioSrc && audioRef.current) {
            // `audioRef` and `audioSrc` describe the same track almost always - but not while a
            // blend is being armed. Automix repoints the ref at the incoming deck the instant it
            // arms, and `audioSrc` keeps naming the OUTGOING track until playSong has resolved the
            // next URL, which takes an await or two. Playing in that window starts whatever the
            // incoming deck still had loaded from an earlier song AND spends the autoplay intent
            // on it, so when the real source lands there is nothing left to press play with: the
            // deck sits fully buffered at currentTime 0 in silence.
            //
            // The deck's own src attribute is written from `audioSrc`, so an exact match is the
            // whole test. Bail WITHOUT spending the intent - this effect runs again on the commit
            // that gives the deck its real source, and that run is the one meant to start it.
            if (audioRef.current.getAttribute('src') !== audioSrc) return;

            // The deck has already failed on this exact source and something else - the transcode
            // fallback - is off resolving it. play() on an element in error state cannot start
            // anything; it rejects with NotSupportedError. Pressing it here only spends the intent,
            // so when the recovered source lands there is nothing left to start the deck with.
            // Bail WITHOUT spending it, the same way the autoplay hold below does: replacing the
            // source runs this effect again, and that run is the one meant to start it.
            if (audioRef.current.error) return;

            if (shouldAutoPlayRef.current && !isLyricsLoading) {
                // The deck has its source and is buffering, but its blend is not due yet. Bail
                // WITHOUT spending the intent - this effect runs again when the hold lifts, and
                // that run is the one meant to start it.
                //
                // This is what keeps the load out of the blend. Pressing play here instead starts
                // the fade wherever loading happened to finish, which took the same second or two
                // off every transition and capped an eight second plan at three.
                if (isAutoplayHeld) {
                    // The outgoing deck is still sounding. playSong dropped the state to IDLE on
                    // its way past and nothing else puts it back until this deck starts, so left
                    // alone the transport reads "stopped" for the whole lead - and the play button
                    // it offers would start this deck early and take the blend with it.
                    setPlayerState(PlayerState.PLAYING);
                    return;
                }

                shouldAutoPlayRef.current = false;

                // Automix starts the next track seconds early, so a pause can land after the
                // advance is already in flight and too late to recall. Honour the pause instead:
                // without this the listener presses pause and the next song starts anyway.
                if (suppressAutoplayRef.current) {
                    suppressAutoplayRef.current = false;
                    setPlayerState(PlayerState.PAUSED);
                    return;
                }

                syncOutputGain(getTargetPlaybackVolume(), 0);
                const playPromise = audioRef.current.play();
                if (playPromise !== undefined) {
                    playPromise
                        .then(() => {
                            setPlayerState(PlayerState.PLAYING);
                            setupAudioAnalyzer();
                        })
                        .catch(error => {
                            if (audioRef.current && !audioRef.current.paused && !audioRef.current.ended) {
                                setPlayerState(PlayerState.PLAYING);
                                return;
                            }

                            // A load() landing between play() and its promise aborts the play.
                            // That happens whenever the source changes again while a track is
                            // still starting - skipping during an automix transition is the
                            // reliable way to see it - and the autoplay flag was spent before
                            // play() was ever called, so nothing would press play again and the
                            // app sits silent. Put the intent back for the next run.
                            if (error.name === 'AbortError') {
                                shouldAutoPlayRef.current = true;
                                return;
                            }

                            if (error.name === 'NotAllowedError') {
                                setStatusMsg({ type: 'info', text: t('status.clickToPlay') });
                                setPlayerState(PlayerState.PAUSED);
                            }
                        });
                }
            }
        }
    }, [audioRef, audioSrc, getTargetPlaybackVolume, isAutoplayHeld, isLyricsLoading, setPlayerState, setStatusMsg, setupAudioAnalyzer, shouldAutoPlayRef, suppressAutoplayRef, syncOutputGain, t]);

    // Tells this bridge that the active deck ALREADY holds `src` and is sounding it, so the next time
    // `audioSrc` settles on that value the reload effect above treats it as a no-op instead of calling
    // load(). Used when a transition is cancelled back onto the deck still playing the outgoing track:
    // that deck has the song loaded and playing, and reloading it would run the whole song-change
    // shape - a fresh load, a visible hitch - for a track that never actually left.
    const adoptActiveDeckSource = useCallback((src: string) => {
        previousAudioSrcRef.current = src;
    }, []);

    return {
        setupAudioAnalyzer,
        cacheSongAssets,
        cacheSongAssetsFor,
        adoptActiveDeckSource,
    };
}
