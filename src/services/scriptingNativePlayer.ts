// src/services/scriptingNativePlayer.ts
//
// Page-side half of the opt-in "原生播放" route. Scripting's native AVPlayer owns the real
// audio output; this module only (a) sends commands across the WKWebView bridge and
// (b) feeds a read-only media shim so Folia's lyrics, scrobbling, Media Session observers and
// transport UI keep seeing an <audio>-shaped object.

import { MediaShim } from './mediaShim';
import { currentTime } from '../stores/motionSignals';
import { PlayerState } from '../types';
import { setDuration, setPlayerState, usePlaybackStore } from '../stores/usePlaybackStore';
import type { SongResult } from '../types';
import { getPlaybackSongKey } from '../utils/appPlaybackGuards';
import { getSongAlbumLabel, getSongArtistLabel, getSongCoverUrl } from './onlineMusic/songMetadata';
import type { NavidromeSong } from '../types/navidrome';

type NativeModeWindow = Window & {
  __foliaNativeMode?: boolean;
  __foliaNativeCommand?: (command: Record<string, unknown>) => boolean;
  __foliaNativeOnState?: (listener: (payload: NativeStatePayload) => void) => () => void;
};

export type NativeStatePayload = {
  event: 'state' | 'ready' | 'loaded' | 'ended' | 'error' | 'appQueue';
  trackId?: string;
  title?: string;
  artist?: string;
  album?: string;
  playing?: boolean;
  position?: number;
  duration?: number;
  message?: string;
  at?: number;
  /** `appQueue` only: the app-owned queue mirrored to the page (App is the single source of truth). */
  tracks?: AppQueueTrack[];
  currentId?: string;
  currentIndex?: number;
};

/** One row of the app-owned Navidrome queue, pushed with `event: 'appQueue'`. */
export type AppQueueTrack = {
  id: string;
  title: string;
  artist: string;
  album: string;
  artwork: string;
  duration: number;
  streamUrl?: string;
  coverArtUrl?: string;
  navidromeId?: string;
};

export type ScriptingTrack = {
  id: string;
  src: string;
  title: string;
  artist: string;
  album: string;
  /** Cover URL forwarded to the native side so it can cache the cover for the system Now Playing panel. */
  artwork?: string;
  position: number;
  /**
   * Playback intent. Pass `shouldAutoPlayRef.current`: a session restore at boot with
   * autoPlayOnLaunch off carries false so the engine only preloads the source (cover, duration,
   * lyrics, progress all render) and stays paused until the user actually presses play. Every
   * explicit play / skip carries true. Omitted -> native defaults to true for compatibility.
   */
  autoplay?: boolean;
  /** Kept when a local file is exported, so AVPlayer can infer the format from the extension. */
  fileName?: string;
};

const nativeWindow = (): NativeModeWindow | null =>
  typeof window === 'undefined' ? null : (window as NativeModeWindow);

/** True when the Scripting host injected the flag at documentStart. */
export const isScriptingNativeMode = (): boolean => nativeWindow()?.__foliaNativeMode === true;

/** True when the native engine is the one currently sounding. */
export const isScriptingRoute = (): boolean =>
  isScriptingNativeMode() && usePlaybackStore.getState().playbackRoute === 'scripting';

export const scriptingMediaShim = new MediaShim('scripting:', () => readClock());

let clockBase = 0;
let clockAt = 0;
let clockPlaying = false;
/**
 * After a user seek AVPlayer keeps reporting the pre-seek position for a short while (network
 * streams seek asynchronously). Ignore those stale state snapshots so the bar does not jump back.
 */
let seekGuardUntil = 0;
let seekTarget = 0;
let installed = false;
let timer: ReturnType<typeof setInterval> | null = null;
let lastTrackId = '';
/** Guard against a single AVPlayer item emitting `ended` more than once (would skip two songs). */
let lastEndedTrackId = '';
/**
 * Set once the app pushes its own queue. From then on the app is the single source of truth:
 * the page renders queue/current song/lyrics from the mirror and stops pushing its stale queue back.
 */
let appQueueOwned = false;
/**
 * The app pushes a queue at boot with currentIndex = -1 on purpose: nothing is selected, so the
 * page must still be allowed to preload its remembered song. Only once a row is selected has the
 * app actually issued a native `load`, and the page must stop loading the same song a second time.
 */
let appQueueHasCurrent = false;
let lastAppliedQueueKey = '';
let lastLyricsSongKey = '';
/** Guard against overlapping lyric fetches for the same song when queue pushes arrive quickly. */
let lyricsInFlightKey = '';
/** Current track length from the app-owned queue, used when AVPlayer has not resolved duration yet. */
let appQueueDuration = 0;
/**
 * play()/pause() are asynchronous on AVPlayer's side: the app echoes a state snapshot at command
 * time, which can still hold the OLD timeControlStatus, and onTimeControlStatusChanged (plus the
 * 500 ms poll) follow with the truth. Ignore an opposing snapshot briefly so the button never
 * flickers back, then let the real app state win. Mirrors seekGuardUntil above.
 */
let transportGuardUntil = 0;
let transportExpectPlaying = false;

/**
 * Queue.playAt pushes a bare Navidrome id (e.g. "123") as `trackId`, while the page identifies a
 * song by getPlaybackSongKey (`navidrome:123`). Normalise both to ONE key: otherwise every 500 ms
 * state push looks like a track change, resetting the clock / duration on every tick.
 */
function canonicalNativeTrackId(raw: string): string {
  if (!raw) return raw;
  if (appQueueOwned && raw.indexOf(':') < 0) return `navidrome:${raw}`;
  return raw;
}

/** True once the app owns the queue: the page must delegate play/skip commands to it. */
export const isScriptingQueueOwned = (): boolean => appQueueOwned;
/** True once the app has selected a row and loaded it (page must not load that song again). */
export const isAppQueueCurrentLoaded = (): boolean => appQueueOwned && appQueueHasCurrent;

function readClock(): number {
  if (!clockPlaying) return clockBase;
  return clockBase + (Date.now() - clockAt) / 1000;
}

function post(command: Record<string, unknown>): boolean {
  return nativeWindow()?.__foliaNativeCommand?.(command) === true;
}

function bytesToBase64(bytes: Uint8Array, start: number, end: number): string {
  let binary = '';
  for (let i = start; i < end; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Export a WebView-local blob file to the native sandbox, then ask AVPlayer to open it. */
async function loadLocalTrack(track: ScriptingTrack): Promise<void> {
  const response = await fetch(track.src);
  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  post({
    cmd: 'loadLocalStart',
    id: track.id,
    fileName: track.fileName ?? `${track.title || 'track'}.mp3`,
    title: track.title,
    artist: track.artist,
    album: track.album,
    artwork: track.artwork,
    position: track.position,
    autoplay: track.autoplay !== false,
  });
  // 48 KiB of raw bytes stays well below WKWebView's single-message budget after base64.
  const chunkSize = 48 * 1024;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    post({
      cmd: 'loadLocalChunk',
      id: track.id,
      base64: bytesToBase64(bytes, offset, Math.min(offset + chunkSize, bytes.length)),
    });
  }
  post({ cmd: 'loadLocalEnd', id: track.id });
}

/** Start a track on the native engine. Local blobs are streamed across in chunks. */
export async function loadScriptingTrack(track: ScriptingTrack): Promise<void> {
  if (!isScriptingNativeMode()) return;
  lastTrackId = track.id;
  // A newly loaded track opens a fresh end-of-song cycle: its future `ended` may advance once.
  lastEndedTrackId = '';
  if (track.src.startsWith('blob:')) {
    try {
      await loadLocalTrack(track);
    } catch (error) {
      console.warn('[ScriptingNative] local export failed', error);
    }
    return;
  }
  post({
    cmd: 'load',
    id: track.id,
    src: track.src,
    title: track.title,
    artist: track.artist,
    album: track.album,
    artwork: track.artwork,
    position: track.position,
    autoplay: track.autoplay !== false,
  });
}

export function scriptingTransport(
  command: 'play' | 'pause' | 'stop' | 'seek' | 'rate' | 'volume',
  value?: number,
): boolean {
  // Web is UI only in the app script: every transport intent goes to the app engine,
  // even before the first appQueue push has flipped playbackRoute to 'scripting'.
  if (!isScriptingNativeMode()) return false;
  if (command === 'play' || command === 'pause') {
    transportExpectPlaying = command === 'play';
    transportGuardUntil = Date.now() + 700;
  }
  return post({ cmd: command, ...(value === undefined ? {} : {
    ...(command === 'seek' ? { position: value } : {}),
    ...(command === 'rate' ? { rate: value } : {}),
    ...(command === 'volume' ? { volume: value } : {}),
  }) });
}

/** Set while the app invokes our registered queue control (lock-screen / end-of-song skip). */
let appInitiatedQueueCall = false;

// Keep a tap from Web until the native bridge accepts it. Web never resolves or plays audio
// itself, so buffering avoids both a lost click and a local Web Audio fallback.
let pendingNativePlayById: string | null = null;
let pendingNativePlayTimer: ReturnType<typeof setTimeout> | null = null;
let pendingNativePlayAttempts = 0;
const PENDING_NATIVE_PLAY_RETRY_MS = 150;
const PENDING_NATIVE_PLAY_MAX_ATTEMPTS = 80;

/** Retry a buffered playById until the WebView bridge is ready (or the tap expires). */
export function flushPendingNativePlayById(): void {
  const id = pendingNativePlayById;
  if (id === null || !isScriptingNativeMode() || appInitiatedQueueCall) {
    if (pendingNativePlayTimer !== null) {
      clearTimeout(pendingNativePlayTimer);
      pendingNativePlayTimer = null;
    }
    return;
  }
  if (post({ cmd: 'playById', id })) {
    pendingNativePlayById = null;
    pendingNativePlayAttempts = 0;
    if (pendingNativePlayTimer !== null) {
      clearTimeout(pendingNativePlayTimer);
      pendingNativePlayTimer = null;
    }
    return;
  }
  pendingNativePlayAttempts += 1;
  if (pendingNativePlayAttempts >= PENDING_NATIVE_PLAY_MAX_ATTEMPTS) {
    pendingNativePlayById = null;
    pendingNativePlayAttempts = 0;
    if (pendingNativePlayTimer !== null) {
      clearTimeout(pendingNativePlayTimer);
      pendingNativePlayTimer = null;
    }
    console.warn('[ScriptingNative] playById bridge never became ready', id);
    return;
  }
  pendingNativePlayTimer = setTimeout(flushPendingNativePlayById, PENDING_NATIVE_PLAY_RETRY_MS);
}

function bufferNativePlayById(id: string): void {
  pendingNativePlayById = id;
  pendingNativePlayAttempts = 0;
  if (pendingNativePlayTimer === null) {
    pendingNativePlayTimer = setTimeout(flushPendingNativePlayById, PENDING_NATIVE_PLAY_RETRY_MS);
  }
}

/**
 * Web UI skip buttons. Once the app owns the queue the page no longer resolves or loads the next
 * source itself, so the skip must be handed to the controller that actually drives AVPlayer.
 */
export function scriptingQueueTransport(direction: 'next' | 'prev'): boolean {
  // Never bounce an app-initiated skip back into the app: that would advance two tracks or loop.
  if (appInitiatedQueueCall) return false;
  if (!isScriptingNativeMode()) return false;
  return post({ cmd: direction });
}

/**
 * Play a row of the app-owned queue by index (e.g. tapping a Lattice poster of a song that is
 * not the current one). The Web route cannot resolve or load the stream on its own once the app
 * owns the queue: `usePlaybackAudioBridge` deliberately short-circuits native `load` while
 * `isAppQueueCurrentLoaded()` is true. Hand the index to the app controller, which resolves the source,
 * drives AVPlayer and re-pushes the mirrored queue/current index so every UI agrees.
 */
export function scriptingQueuePlayIndex(index: number): boolean {
  // Never bounce an app-initiated row select back into the app (double advance / loop).
  if (appInitiatedQueueCall) return false;
  if (!isScriptingNativeMode()) return false;
  if (!Number.isFinite(index) || index < 0) return false;
  if (post({ cmd: 'playIndex', index })) return true;
  return isScriptingNativeMode();
}

/**
 * Play a Navidrome song by its stable media id. This is the primary way the page asks the app to
 * play a song: the page knows only the song's identity, never a queue position, because its own
 * list (album / playlist / search / favorites) can be a different view from the app-owned queue.
 * The app resolves the id inside its own queue, drives AVPlayer and re-pushes the mirrored queue.
 */
export function scriptingQueuePlayById(id: string): boolean {
  // Never bounce an app-initiated row select back into the app (double advance / loop).
  if (appInitiatedQueueCall) return false;
  if (!id) return false;
  if (!isScriptingNativeMode()) return false;
  if (post({ cmd: 'playById', id })) return true;
  bufferNativePlayById(id);
  return true;
}

/** Returns true when the seek was handed to the native engine. */
export function seekScriptingPlayback(time: number): boolean {
  if (!isScriptingNativeMode()) return false;
  const now = Date.now();
  clockBase = time;
  clockAt = now;
  seekTarget = time;
  // One app poll (500 ms) plus transport delay: trust our local clock until AVPlayer
  // actually applies the seek and its next state snapshot matches the target again.
  seekGuardUntil = now + 900;
  scriptingMediaShim.markSeeked();
  currentTime.set(time);
  return scriptingTransport('seek', time);
}

/**
 * Defensive duration parsing for the app->page queue bridge. The app already normalises this,
 * but an older app bundle (or a hand-edited queue) may still send a string or "m:ss", so never
 * let one bad value turn every row into the same 0:00.
 */
function parseQueueDurationSeconds(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : 0;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return 0;
    if (text.includes(':')) {
      const parts = text.split(':').map(part => Number(part.trim()));
      if (parts.length && parts.every(part => Number.isFinite(part))) {
        let seconds = 0;
        for (const part of parts) seconds = seconds * 60 + part;
        return Math.max(0, seconds);
      }
      return 0;
    }
    const numeric = Number(text);
    return Number.isFinite(numeric) ? Math.max(0, numeric) : 0;
  }
  return 0;
}

/** Build the smallest faithful NavidromeSong the Folia UI can render from an app queue row. */
function appQueueTrackToSong(track: AppQueueTrack, index: number): NavidromeSong {
  const navidromeId = String(track.navidromeId || track.id || '');
  const numericId = navidromeId.startsWith('plugin:')
    ? (() => { let hash = 0; for (let i = 0; i < navidromeId.length; i++) hash = (hash * 31 + navidromeId.charCodeAt(i)) | 0; return Math.abs(hash); })()
    : parseInt(navidromeId.replace(/\D/g, ''), 10);
  const cover = track.coverArtUrl || track.artwork || undefined;
  return {
    // Negative id avoids colliding with online/local catalogues, matching toNavidromeSong().
    id: -Math.abs(numericId || Date.now() + index),
    name: track.title || '',
    artists: [{ id: 0, name: track.artist || '' }],
    album: { id: 0, name: track.album || '', coverUrl: cover },
    durationMs: Math.round(parseQueueDurationSeconds(track.duration) * 1000),
    isNavidrome: true,
    sourceRef: { kind: 'navidrome', mediaId: navidromeId },
    navidromeData: {
      id: navidromeId,
      streamUrl: track.streamUrl || '',
      coverArtUrl: cover,
      albumId: '',
      artistId: '',
      path: '',
      suffix: '',
    },
  } as NavidromeSong;
}

/**
 * Apply the app-owned queue to the page so the controller and the lyrics render from the very
 * track the native engine is sounding. The app pushes this on queue load, skip and row tap;
 * de-duplicating by (queue, index) keeps repeated pushes from reloading lyrics or re-rendering.
 */
async function applyAppQueue(payload: NativeStatePayload): Promise<void> {
  const tracks = payload.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) {
    // The app handed the queue back to the page (Navidrome switched off).
    appQueueOwned = false;
    appQueueHasCurrent = false;
    appQueueDuration = 0;
    lastAppliedQueueKey = '';
    lastLyricsSongKey = '';
    lyricsInFlightKey = '';
    return;
  }
  appQueueOwned = true;

  const rawIndex = Number(payload.currentIndex);
  const currentIndex = Number.isFinite(rawIndex)
    ? Math.trunc(rawIndex)
    : -1;
  appQueueHasCurrent = currentIndex >= 0;
  const currentTrack = currentIndex >= 0 ? tracks[currentIndex] : null;
  appQueueDuration = currentTrack ? parseQueueDurationSeconds(currentTrack.duration) : 0;
  const coverUrl = currentTrack ? (currentTrack.coverArtUrl || currentTrack.artwork || '') : '';

  const store = usePlaybackStore.getState();
  // Folia's cover resolver prefers `cachedCoverUrl` over the song's own metadata, and the
  // app-owned switch never goes through playSong (the only path that refreshes that cache).
  // So write it here on EVERY push - before de-duplication and before setCurrentSong, which
  // makes usePlaybackAudioBridge forward this same cover back to the native Now Playing panel.
  // Writing before the key check is deliberate: a repeated queue/index can still carry a
  // corrected cover (late-resolved artwork), and rapid skips must never leave a stale cover.
  // When the app pushes the queue with NO selected track (first launch, currentIndex = -1),
  // leave the cached cover alone so the page's own session restore can show its remembered song.
  if (currentTrack) {
    const nextCover = coverUrl || null;
    if (store.cachedCoverUrl !== nextCover) store.setCachedCoverUrl(nextCover);
  }

  const songs = tracks.map(appQueueTrackToSong);
  const current = currentIndex >= 0
    ? songs[currentIndex]
    : songs.find(song => getPlaybackSongKey(song) === payload.currentId) ?? null;

  const key = tracks.map(track => String(track.id)).join('|') + '#' + currentIndex;
  const queueChanged = key !== lastAppliedQueueKey;
  if (queueChanged) {
    lastAppliedQueueKey = key;
    // The native engine already owns playback; skip the page transition deck and mark the route.
    store.setPlaybackRoute('scripting');
    store.setPlayQueue(songs);
  }
  if (!current) return;
  // The app's current row is authoritative. A previous session restore (or a late store write)
  // may have left a different song current, so always align it before resolving lyrics.
  if (queueChanged || !store.currentSong || getPlaybackSongKey(store.currentSong) !== getPlaybackSongKey(current)) {
    store.setCurrentSong(current);
  }
  // Match the id the native engine will echo in `state` events (loadScriptingTrack posts this key).
  lastTrackId = getPlaybackSongKey(current);

  const songKey = lastTrackId;
  // Only skip when we already have RESOLVED lyrics for this exact song. A failed/empty first
  // attempt must NOT set the key — otherwise a transient mirror/network miss would leave lyrics
  // blank forever. The queue is re-pushed on load/skip/rescan, so a later push retries the fetch.
  if (songKey === lastLyricsSongKey || songKey === lyricsInFlightKey) return;
  lyricsInFlightKey = songKey;
  // Drop the previous song's lyrics immediately; the new ones arrive from the mirror below.
  store.setLyricsState(null);

  try {
    const [{ getNavidromeConfig }, { hydrateNavidromeLyricPayload, resolvePreferredNavidromeLyrics }] =
      await Promise.all([import('./navidromeService'), import('../utils/appNavidromeLyrics')]);
    const config = getNavidromeConfig();
    if (config == null) return;
    const navidromeSong = current as NavidromeSong;
    await hydrateNavidromeLyricPayload(config, navidromeSong);
    const lyrics = await resolvePreferredNavidromeLyrics(navidromeSong);
    // A newer queue/song may have landed while the lyric request was in flight.
    if (lastTrackId !== songKey) return;
    usePlaybackStore.getState().setLyricsState(lyrics);
    // Mark resolved ONLY when lyrics actually came back. Empty result = keep retryable.
    if (lyrics != null) lastLyricsSongKey = songKey;
  } catch (error) {
    console.warn('[ScriptingNative] appQueue lyrics failed', error);
  } finally {
    if (lyricsInFlightKey === songKey) lyricsInFlightKey = '';
  }
}

function handleState(payload: NativeStatePayload): void {
  if (!isScriptingNativeMode()) return;
  // The app owns queue/current song/lyrics; this event is not an audio clock tick.
  if (payload.event === 'appQueue') {
    void applyAppQueue(payload);
    return;
  }
  const position = Number.isFinite(payload.position) ? Number(payload.position) as number : 0;
  const duration = Number.isFinite(payload.duration) ? Number(payload.duration) as number : 0;
  const playing = payload.playing === true;
  const trackId = canonicalNativeTrackId(payload.trackId ?? lastTrackId);
  const event = payload.event;

  if (event === 'error') {
    console.warn('[ScriptingNative]', payload.message ?? 'playback error');
    return;
  }

  const trackChanged = !!trackId && trackId !== lastTrackId;
  lastTrackId = trackId;

  if (event === 'loaded' || event === 'ready') {
    scriptingMediaShim.beginTrack(trackId);
  }
  // The idle <audio> element never fires loadedmetadata on the native route, so App.tsx's
  // setDuration() hook never runs and the progress bar's total stays 00:00. Mirror the length
  // into the store the UI actually reads, falling back to the queue's Navidrome duration while
  // AVPlayer is still resolving the stream's own duration.
  const shownDuration = duration > 0 ? duration : appQueueDuration;
  if (shownDuration > 0) {
    scriptingMediaShim.setDuration(shownDuration);
    if (usePlaybackStore.getState().duration !== shownDuration) setDuration(shownDuration);
  }

  // `at` is the app's SEND timestamp. Anchoring on our receive time (Date.now()) rebases the
  // clock on every 500 ms push, so the progress bar keeps jumping backwards by the transport
  // delay. Reject stale / EMPTY_STATE timestamps so one bad value cannot extrapolate into a
  // huge phantom position.
  const now = Date.now();
  const reportedAt = Number.isFinite(payload.at) ? Number(payload.at) : 0;
  const clockTime = reportedAt > 0 && reportedAt <= now && now - reportedAt < 2000 ? reportedAt : now;

  if (trackChanged) {
    // A new source starts from its own position; never inherit the previous track's tail.
    clockBase = position;
    clockAt = clockTime;
    seekGuardUntil = 0;
    // A command window from the previous song must not swallow this song's first real state.
    transportGuardUntil = 0;
    scriptingMediaShim.markSeeked();
  } else if (now < seekGuardUntil && Math.abs(position - seekTarget) > 1.5) {
    // Stale snapshot emitted before AVPlayer applied our seek - trust the local clock.
  } else {
    const jumped = Math.abs(position - clockBase) > 5;
    clockBase = position;
    clockAt = clockTime;
    if (jumped) scriptingMediaShim.markSeeked();
  }

  if (playing !== clockPlaying) {
    // Inside the command window an opposing snapshot is the app sampling AVPlayer before
    // play()/pause() actually took effect. Leave the button on the last real state and wait for
    // onTimeControlStatusChanged / the 500 ms poll to deliver the truth.
    if (now < transportGuardUntil && playing !== transportExpectPlaying) {
      console.debug('[ScriptingNative] ignored pre-settle transport snapshot', { playing, expected: transportExpectPlaying });
    } else {
      transportGuardUntil = 0;
      clockPlaying = playing;
      if (playing) scriptingMediaShim.markPlaying();
      else scriptingMediaShim.markPaused();
      setPlayerState(playing ? PlayerState.PLAYING : PlayerState.PAUSED);
    }
  }

  if (event === 'ended') {
    scriptingMediaShim.markEnded();
    clockPlaying = false;
    transportGuardUntil = 0;
    setPlayerState(PlayerState.PAUSED);
    // AVPlayer can fire `ended` twice for one item (e.g. a seek near the tail). Advance once per track.
    const alreadyAdvanced = !!trackId && trackId === lastEndedTrackId;
    if (trackId) lastEndedTrackId = trackId;
    if (!alreadyAdvanced) {
      // Drive the real App-side queue control registered for the native route (the same path the
      // lock-screen next button uses). The legacy labelled-button click is unreliable on the
      // native route, so keep it only as a fallback for older bundles that lack the control.
      const queue = window.__foliaNativeQueue;
      if (queue && typeof queue.next === 'function') queue.next();
      else void window.__foliaSkip?.('next');
    }
  } else {
    currentTime.set(readClock());
  }
}

declare global {
  interface Window {
    __foliaSkip?: (direction: 'next' | 'prev') => string;
    __foliaNativeQueue?: ScriptingQueueControl;
  }
}

/** Page-side control surface the native app drives for lock-screen skip and the queue sheet. */
export type ScriptingQueueControl = {
  next: () => void;
  prev: () => void;
  /** Play the queue row at this index (page resolves the real audio source). */
  playIndex: (index: number) => void;
};

/**
 * Callbacks supplied by App.tsx. They are stored behind a getter object so the mount-time
 * registration never closes over a stale render: App updates the object each render.
 */
export type ScriptingQueueHandlers = {
  next: () => void;
  prev: () => void;
  playSongAt: (index: number) => void;
  /** Optional: a serializable mirror of the current queue for the native list. */
  snapshot?: () => { tracks: Array<{ id: string; title: string; artist: string; album: string; artwork: string; duration: number }>; currentId: string };
};

/** Install the bridge listener once. Called from App.tsx on mount. */
export function installScriptingNativeBridge(): () => void {
  const target = nativeWindow();
  if (installed || !target?.__foliaNativeOnState) return () => {};
  installed = true;
  const unsubscribe = target.__foliaNativeOnState(handleState);
  // The app may have pushed its queue before the page installed this listener (documentStart runs
  // first). Ask for a replay so the page never renders its own stale queue as the source of truth.
  post({ cmd: '__appQueueRequest' });
  timer = setInterval(() => {
    if (!isScriptingRoute()) return;
    currentTime.set(readClock());
  }, 250);
  return () => {
    unsubscribe();
    if (timer != null) clearInterval(timer);
    timer = null;
    installed = false;
  };
}

let getQueueHandlers: (() => ScriptingQueueHandlers) | null = null;
let queueControlInstalled = false;

/**
 * Register the real App callbacks behind the global control object the native app calls.
 * `getHandlers` is a stable getter (App keeps the fresh functions in a ref updated each render),
 * so registration happens once while every call reads the latest logic.
 */
export function registerScriptingQueueControl(getHandlers: () => ScriptingQueueHandlers): () => void {
  getQueueHandlers = getHandlers;
  if (queueControlInstalled) return () => {};
  queueControlInstalled = true;
  // Mark app-originated calls so a handler that routes Web UI skips to the app does not bounce
  // this very command back (double advance / infinite loop).
  const withAppQueueCall = <T>(run: () => T): T => {
    appInitiatedQueueCall = true;
    try { return run(); } finally { appInitiatedQueueCall = false; }
  };
  const control: ScriptingQueueControl = {
    next: () => withAppQueueCall(() => getQueueHandlers?.().next()),
    prev: () => withAppQueueCall(() => getQueueHandlers?.().prev()),
    playIndex: (index: number) => withAppQueueCall(() => getQueueHandlers?.().playSongAt(index)),
  };
  if (typeof window !== 'undefined') window.__foliaNativeQueue = control;
  return () => {
    getQueueHandlers = null;
    queueControlInstalled = false;
    if (typeof window !== 'undefined') delete window.__foliaNativeQueue;
  };
}

/**
 * Mirror Folia's playQueue + current song to the native app so its queue sheet can list and
 * drive it. Called on queue/current-song changes; a no-op off the native route.
 */
export function publishScriptingQueue(
  queue: SongResult[],
  currentSong: SongResult | null,
): void {
  if (!isScriptingNativeMode()) return;
  // App owns the queue now. Pushing the page's stale queue back would overwrite the native
  // queue sheet and create two competing "current song" sources.
  if (appQueueOwned) return;
  const tracks = queue.map(song => ({
    id: getPlaybackSongKey(song),
    title: song.name || '',
    artist: getSongArtistLabel(song),
    album: getSongAlbumLabel(song),
    artwork: getSongCoverUrl(song) || '',
    duration: Math.round((song.durationMs || 0) / 1000),
  }));
  post({
    cmd: 'queue',
    tracks,
    currentId: currentSong ? getPlaybackSongKey(currentSong) : '',
    at: Date.now(),
  });
}
