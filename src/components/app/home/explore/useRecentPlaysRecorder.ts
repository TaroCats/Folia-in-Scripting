import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import type { SongResult } from '../../../../types';
import { navidromePlayAccount, noteSongListened, noteSongPlayed } from './recentPlays';
import { useOnlineProviderAccountStore } from '../../../../stores/useOnlineProviderAccountStore';
import { getPlaybackSongKey, getPlaybackSourceRef } from '../../../../utils/appPlaybackGuards';
import { usePlaybackStore } from '../../../../stores/usePlaybackStore';
import { getObservedMedia, type ObservedMedia } from '../../../../services/hifi/hifiMediaShim';
import { getNavidromeConfig } from '../../../../services/navidromeService';

// src/components/app/home/explore/useRecentPlaysRecorder.ts
// Writes Folia's own record of the songs played here (recentPlays.ts). A song (of an online
// platform, a local file or a Navidrome server; not another app's on the stage) is reported in two ways, by how much of it has really sounded: as played after a few
// seconds, and as listened to after half of it (four minutes of a long one). Each further length
// of it that sounds after that is one more listening: a song on repeat, or taken back to its
// start, is listened to again without ever being another song.
//
// Two clocks feed the same reporter. On a browser / HiFi deck the page's <audio> fires timeupdate.
// On the Scripting native route AVPlayer owns audio and the page's <audio> is idle (no timeupdate),
// so the app's pushed state (position / playing / duration, ~500 ms) is the clock instead. The
// native route also exposes __foliaFlushRecentPlay: the app calls it at shutdown so a track played
// for less than the "played" threshold is still recorded before the WebView goes away.

/** A song skipped sooner than this was not played. */
export const RECENT_PLAY_SECONDS = 5;
/** A song is listened to once this share of it has sounded... */
const LISTENING_SHARE = 0.5;
/** ...or this much of it, where that is less. */
export const LISTENING_SECONDS_AT_MOST = 4 * 60;
/** The length taken for a song whose own is not known. */
export const USUAL_SONG_SECONDS = 4 * 60;
/** A step of the playing position larger than this is a seek, not sound. */
const MAX_STEP_SECONDS = 2;

type UseRecentPlaysRecorderParams = {
    audioRef: RefObject<HTMLAudioElement | null>;
    currentSong: SongResult | null;
    /** Changes when automix hands playback to the other deck, so the listener follows it. */
    activeDeck: string;
};

type NativeStateLike = {
    event?: string;
    trackId?: string;
    playing?: boolean;
    position?: number;
    duration?: number;
};

type NativeStateWindow = Window & {
    __foliaNativeMode?: boolean;
    __foliaNativeOnState?: (listener: (payload: NativeStateLike) => void) => () => void;
    __foliaFlushRecentPlay?: () => void;
};

/**
 * The app pushes a canonical `navidrome:<id>` for queue tracks but a bare id for local files,
 * while the page keys every song as `<kind>:<mediaId>`. Accept both so local playback is not
 * silently dropped from the history.
 */
const sameNativeTrack = (trackId: string | undefined, songKey: string | null): boolean => {
    if (!trackId) return true;
    if (!songKey) return false;
    if (trackId === songKey) return true;
    return trackId === songKey.slice(songKey.indexOf(':') + 1);
};

/**
 * Follows the position of whatever is playing and reports each time as much of it has sounded,
 * in seconds, as `dueAt` asks for the next report; both are handed how many reports were made
 * before. Paused time and seeks add nothing. Returns what stops the following.
 */
export const whenHeard = (audio: ObservedMedia, dueAt: (reports: number) => number, onHeard: (reports: number) => void): (() => void) => {
    let heard = 0;
    let reports = 0;
    let last = audio.currentTime || 0;
    function handleTimeUpdate() {
        const now = audio.currentTime || 0;
        const step = now - last;
        last = now;
        if (audio.paused || step <= 0 || step > MAX_STEP_SECONDS) return;
        heard += step;
        if (heard < dueAt(reports)) return;
        reports += 1;
        onHeard(reports - 1);
    }
    audio.addEventListener('timeupdate', handleTimeUpdate);
    return () => audio.removeEventListener('timeupdate', handleTimeUpdate);
};

// The length of the song in seconds: that of what is sounding where the element knows it, else
// what the catalogue says, else the usual one. Never less than twice what makes a song played: a
// listening is not due before the song is played, nor at every step for a length that is wrong.
// `audio` is null on the native route, where the length comes from the pushed state / catalogue.
const lengthOf = (audio: ObservedMedia | null, song: SongResult | null): number => {
    const sounding = audio ? audio.duration : NaN;
    const catalogued = Number(song?.durationMs) / 1000;
    const length = Number.isFinite(sounding) && sounding > 0 ? sounding
        : Number.isFinite(catalogued) && catalogued > 0 ? catalogued : USUAL_SONG_SECONDS;
    return Math.max(length, 2 * RECENT_PLAY_SECONDS);
};

export const useRecentPlaysRecorder = ({ audioRef, currentSong, activeDeck }: UseRecentPlaysRecorderParams): void => {
    // The song as it is when it has been heard: its details may be filled in while it plays, and
    // each time the app holds another object for the same song.
    const song = useRef(currentSong);
    song.current = currentSong;
    const songKey = currentSong ? getPlaybackSongKey(currentSong) : null;
    // On the HiFi route the song sounds through mpv, and its position is the HiFi media shim's.
    const playbackRoute = usePlaybackStore(state => state.playbackRoute);

    /** Report one "heard" step. Shared by the Web audio clock and the native state clock. */
    const report = (reports: number, lengthSeconds: number): void => {
        const heard = song.current;
        const source = heard ? getPlaybackSourceRef(heard) : null;
        if (!heard || !source || source.kind === 'stage') return;
        // The account at that moment: a listener can sign out or in during the song. A Navidrome
        // song's is the user at its server; a local file has none.
        const accountId = source.kind === 'online'
            ? String(useOnlineProviderAccountStore.getState().accounts[source.providerId]?.user?.id ?? '')
            : source.kind === 'navidrome' ? navidromePlayAccount(getNavidromeConfig()) : '';
        if (reports === 0) noteSongPlayed(heard, accountId);
        else noteSongListened(heard, accountId, lengthSeconds * 1000, reports > 1);
    };

    useEffect(() => {
        const nativeWindow = typeof window !== 'undefined' ? (window as NativeStateWindow) : null;
        if (nativeWindow?.__foliaNativeMode === true) {
            // Native route: the idle page <audio> never fires timeupdate. The app pushes a state
            // tick about every 500 ms with position / playing / duration. Record the song on the
            // very first tick that says it is playing — waiting for five seconds of accumulated
            // position would lose the current track whenever the app is quit in between. Later
            // ticks only add "listened" reports for the same song.
            let heard = 0;
            let reports = 0;
            let last = -1;
            const onState = (payload: NativeStateLike) => {
                if (payload.event !== 'state') return;
                const heardSong = song.current;
                if (!heardSong || !songKey) return;
                if (!sameNativeTrack(payload.trackId, songKey)) return;
                const position = Number.isFinite(payload.position) ? Number(payload.position) as number : 0;
                const pushed = Number(payload.duration);
                const length = Math.max(
                    Number.isFinite(pushed) && pushed > 0 ? pushed : lengthOf(null, heardSong),
                    2 * RECENT_PLAY_SECONDS,
                );
                if (payload.playing === true && reports === 0) {
                    // The app owns playback: one "playing" state is enough. Do not wait for a
                    // position delta, or an immediate exit throws away what was already playing.
                    reports = 1;
                    report(0, length);
                }
                if (payload.playing !== true) {
                    last = position;
                    return;
                }
                if (last < 0) {
                    last = position;
                    return;
                }
                const step = position - last;
                last = position;
                if (step <= 0 || step > MAX_STEP_SECONDS) return;
                heard += step;
                const dueAt = Math.min(length * LISTENING_SHARE, LISTENING_SECONDS_AT_MOST) + (reports - 1) * length;
                if (heard < dueAt) return;
                reports += 1;
                report(reports - 1, length);
            };
            const unsubscribe = nativeWindow.__foliaNativeOnState?.(onState);
            // Last resort for the app's shutdown: if no "playing" tick ever reached the page
            // (WebView torn down before the first state), still write the current song.
            nativeWindow.__foliaFlushRecentPlay = () => {
                if (reports > 0) return;
                const heardSong = song.current;
                if (!heardSong) return;
                const catalogued = Number(heardSong.durationMs) / 1000;
                report(0, Math.max(catalogued > 0 ? catalogued : USUAL_SONG_SECONDS, 2 * RECENT_PLAY_SECONDS));
            };
            return () => {
                unsubscribe?.();
                delete nativeWindow.__foliaFlushRecentPlay;
            };
        }

        // Browser / HiFi route: the <audio> element is the clock.
        const audio = getObservedMedia(audioRef.current);
        if (!audio || !songKey) return undefined;
        // The first report is that the song was played, each one after it a listening. The length
        // is asked for each time: it may not be known yet when the song begins.
        const dueAt = (reports: number): number => {
            if (reports === 0) return RECENT_PLAY_SECONDS;
            const length = lengthOf(audio, song.current);
            return Math.min(length * LISTENING_SHARE, LISTENING_SECONDS_AT_MOST) + (reports - 1) * length;
        };
        return whenHeard(audio, dueAt, reports => report(reports, lengthOf(audio, song.current)));
        // `activeDeck`: `audioRef` names another element after an automix swap; `playbackRoute`: the
        // HiFi media shim stands in for the deck.
    }, [audioRef, activeDeck, playbackRoute, songKey]);
};
