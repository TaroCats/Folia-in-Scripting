// src/services/playbackGraph.ts
// The order the playback nodes are wired in, as one function so the order can be asserted.
//
// This lived inline in usePlaybackAudioBridge, where nothing could reach it: testing it meant
// rendering the hook, and the alternative - a test that rebuilds the same wiring - would have
// passed no matter what the hook did. The order matters enough to be worth reaching (see the
// volume note below), so it moved here and the hook now only owns the refs.
//
// The web build has no equalizer or audio-effect chain: those live in the app / are unsupported
// here. The graph is deliberately minimal - mix, fade, volume, analyser - and the seams left by
// the removed effects are simply straight connections.

type BuildPlaybackGraphParams = {
    context: AudioContext;
    /** Where the mix lands. Everything downstream of here is per-listener, not per-track. */
    analyser: AnalyserNode;
    /** Wires both automix decks into the shared mix point. Returns false if a deck is missing. */
    connectDecks: (context: AudioContext, output: AudioNode) => boolean;
};

export type PlaybackGraph = {
    /** Playback volume. Ramped by syncOutputGain; nothing else may write it. */
    gainNode: GainNode;
    /**
     * Play/pause fade, unity at rest. Its own node because the volume node is rewritten by
     * syncOutputGain on every volume, mute and track start, and the deck gains belong to automix.
     * Owned by services/playbackFade; nothing else may write it.
     */
    fadeNode: GainNode;
    /** False when a deck was missing, so automix will stay idle. Audio still flows. */
    decksConnected: boolean;
};

export const buildPlaybackGraph = ({
    context,
    analyser,
    connectDecks,
}: BuildPlaybackGraphParams): PlaybackGraph => {
    // The shared mix point. Both decks land here so the analyser sees the sum of what is heard.
    const mixNode = context.createGain();
    const decksConnected = connectDecks(context, mixNode);

    // Volume sits after the mix. Nothing upstream changes with it any more.
    const gainNode = context.createGain();

    // The play/pause fade sits between the mix and the volume. Both only multiply, so this order
    // sounds sample for sample like volume-then-fade; it is here so a scene's room can go between
    // the two (scene-engine-design.md 4.10): a pause stops feeding the hall and its tail rings out,
    // while mute and volume still act at once, tail included. With no room the fade feeds the volume
    // directly, so nothing is added to the path.
    const fadeNode = context.createGain();
    mixNode.connect(fadeNode);
    fadeNode.connect(gainNode);

    // The analyser stays last, so the visualiser draws what is actually being heard - including
    // the volume the listener set and, in a scene, its room.
    gainNode.connect(analyser);
    analyser.connect(context.destination);

    console.log('[AudioContext] graph: decks -> mix -> fade -> [room] -> volume -> analyser -> out');

    return { gainNode, fadeNode, decksConnected };
};
