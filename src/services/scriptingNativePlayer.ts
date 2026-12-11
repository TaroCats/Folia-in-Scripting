// src/services/scriptingNativePlayer.ts
//
// Page-side half of the opt-in "原生播放" route. Scripting's native AVPlayer owns the real
// audio output; this module only (a) sends commands across the WKWebView bridge and
// (b) feeds a read-only media shim so Folia's lyrics, scrobbling, Media Session observers and
// transport UI keep seeing an <audio>-shaped object.

import { MediaShim } from './mediaShim';
import { currentTime } from '../stores/motionSignals';
import { PlayerState } from '../types';
import { setPlayerState, usePlaybackStore } from '../stores/usePlaybackStore';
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
let lastAppliedQueueKey = '';
let lastLyricsSongKey = '';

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
  if (!isScriptingRoute()) return false;
  return post({ cmd: command, ...(value === undefined ? {} : {
    ...(command === 'seek' ? { position: value } : {}),
    ...(command === 'rate' ? { rate: value } : {}),
    ...(command === 'volume' ? { volume: value } : {}),
  }) });
}

/** Returns true when the seek was handed to the native engine. */
export function seekScriptingPlayback(time: number): boolean {
  if (!isScriptingRoute()) return false;
  clockBase = time;
  clockAt = Date.now();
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
  const numericId = parseInt(navidromeId.replace(/\D/g, ''), 10);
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
    lastAppliedQueueKey = '';
    lastLyricsSongKey = '';
    return;
  }
  appQueueOwned = true;

  const rawIndex = Number(payload.currentIndex);
  const currentIndex = Number.isFinite(rawIndex)
    ? Math.max(0, Math.min(tracks.length - 1, Math.trunc(rawIndex)))
    : -1;
  const currentTrack = currentIndex >= 0 ? tracks[currentIndex] : null;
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

  const key = tracks.map(track => String(track.id)).join('|') + '#' + currentIndex;
  if (key === lastAppliedQueueKey) return;
  lastAppliedQueueKey = key;

  const songs = tracks.map(appQueueTrackToSong);
  // The native engine already owns playback; skip the page transition deck and mark the route.
  store.setPlaybackRoute('scripting');
  store.setPlayQueue(songs);

  const current = currentIndex >= 0
    ? songs[currentIndex]
    : songs.find(song => getPlaybackSongKey(song) === payload.currentId) ?? null;
  if (!current) return;
  store.setCurrentSong(current);
  // Match the id the native engine will echo in `state` events (loadScriptingTrack posts this key).
  lastTrackId = getPlaybackSongKey(current);

  const songKey = lastTrackId;
  if (songKey === lastLyricsSongKey) return;
  lastLyricsSongKey = songKey;
  // Drop the previous song's lyrics immediately; the new ones arrive from Navidrome below.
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
    if (lastLyricsSongKey !== songKey) return;
    usePlaybackStore.getState().setLyricsState(lyrics);
  } catch (error) {
    console.warn('[ScriptingNative] appQueue lyrics failed', error);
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
  const trackId = payload.trackId ?? lastTrackId;

  if (payload.event === 'error') {
    console.warn('[ScriptingNative]', payload.message ?? 'playback error');
    return;
  }

  if (payload.event === 'loaded' || payload.event === 'ready') {
    scriptingMediaShim.beginTrack(trackId);
    if (duration > 0) scriptingMediaShim.setDuration(duration);
  }

  if (duration > 0) scriptingMediaShim.setDuration(duration);

  // A seek or a track change produces a jump; anything else is ordinary progress.
  if (Math.abs(position - clockBase) > 2 || (trackId && trackId !== lastTrackId)) {
    clockBase = position;
    clockAt = Date.now();
    scriptingMediaShim.markSeeked();
  } else {
    clockBase = position;
    clockAt = Date.now();
  }
  lastTrackId = trackId;

  if (playing !== clockPlaying) {
    clockPlaying = playing;
    if (playing) scriptingMediaShim.markPlaying();
    else scriptingMediaShim.markPaused();
    setPlayerState(playing ? PlayerState.PLAYING : PlayerState.PAUSED);
  }

  if (payload.event === 'ended') {
    scriptingMediaShim.markEnded();
    clockPlaying = false;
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
  const control: ScriptingQueueControl = {
    next: () => getQueueHandlers?.().next(),
    prev: () => getQueueHandlers?.().prev(),
    playIndex: (index: number) => getQueueHandlers?.().playSongAt(index),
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
