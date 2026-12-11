import { describe, expect, it, vi } from 'vitest';
import { buildPlaybackGraph } from '@/services/playbackGraph';

// test/unit/services/playbackGraph.test.ts
// Where the volume fader sits, asserted by walking the graph the app actually builds.
//
// The web build has no equalizer or effect chain, so the graph is just decks -> mix -> fade ->
// volume -> analyser -> out. This walks edges instead of re-stating the wiring, because a test
// that rebuilt the same order would pass whatever the source did.

type FakeNode = { kind: string; connect: (target: FakeNode) => void; disconnect: () => void };

const createFakeContext = () => {
    const edges: Array<[FakeNode, FakeNode]> = [];
    const node = <T extends object>(kind: string, extra = {} as T) => {
        const self = {
            kind,
            connect: (target: FakeNode) => { edges.push([self, target]); },
            disconnect: vi.fn(),
            ...extra,
        } as FakeNode & T;
        return self;
    };
    const param = (value = 0) => ({ value, cancelScheduledValues: vi.fn(), setTargetAtTime: vi.fn() });

    const context = {
        sampleRate: 48_000,
        currentTime: 0,
        destination: node('destination'),
        createGain: () => node('gain', { gain: param(1) }),
        createAnalyser: () => node('analyser', { fftSize: 2048, smoothingTimeConstant: 0.6 }),
    };
    return { context, edges };
};

/** Every distinct route from `from` to the destination, as arrays of nodes. */
const routesToDestination = (edges: Array<[FakeNode, FakeNode]>, from: FakeNode): FakeNode[][] => {
    const routes: FakeNode[][] = [];
    const walk = (at: FakeNode, seen: FakeNode[]) => {
        if (seen.includes(at)) return;             // a cycle cannot reach anything new
        const path = [...seen, at];
        if (at.kind === 'destination') { routes.push(path); return; }
        edges.filter(([a]) => a === at).forEach(([, b]) => walk(b, path));
    };
    walk(from, []);
    return routes;
};

describe('buildPlaybackGraph', () => {
    it('keeps the analyser downstream of the volume fader, so the visualiser draws what is heard', () => {
        const { context, edges } = createFakeContext();
        const analyser = context.createAnalyser();
        const graph = buildPlaybackGraph({
            context: context as unknown as AudioContext,
            analyser: analyser as unknown as AnalyserNode,
            connectDecks: () => true,
        });
        const routes = routesToDestination(edges, graph.gainNode as unknown as FakeNode);
        expect(routes.length).toBeGreaterThan(0);
        routes.forEach(route => expect(route).toContain(analyser as unknown as FakeNode));
        expect(routes[0][routes[0].length - 1]).toBe(context.destination as unknown as FakeNode);
    });

    it('gives the transport its own fade node wired straight into the volume fader', () => {
        const { context, edges } = createFakeContext();
        const analyser = context.createAnalyser();
        const graph = buildPlaybackGraph({
            context: context as unknown as AudioContext,
            analyser: analyser as unknown as AnalyserNode,
            connectDecks: () => true,
        });
        const volume = graph.gainNode as unknown as FakeNode;
        const fade = graph.fadeNode as unknown as FakeNode;

        expect(fade).not.toBe(volume);
        expect(edges.filter(([from]) => from === fade).map(([, to]) => to)).toEqual([volume]);
        expect(edges.filter(([from]) => from === volume).map(([, to]) => to)).toEqual([analyser as unknown as FakeNode]);
        // The shared mix is the only thing feeding the fade now that there are no effects.
        expect(edges.filter(([, to]) => to === fade).map(([from]) => from)).toHaveLength(1);
    });

    it('wires the decks into the shared mix point', () => {
        const { context, edges } = createFakeContext();
        const analyser = context.createAnalyser();
        let mixedInto: AudioNode | null = null;
        buildPlaybackGraph({
            context: context as unknown as AudioContext,
            analyser: analyser as unknown as AnalyserNode,
            connectDecks: (_ctx, output) => { mixedInto = output; return true; },
        });
        expect(mixedInto).not.toBeNull();
        const routes = routesToDestination(edges, mixedInto as unknown as FakeNode);
        expect(routes.length).toBeGreaterThan(0);
    });

    it('reports a deck that failed to connect instead of throwing', () => {
        const { context } = createFakeContext();
        const analyser = context.createAnalyser();
        const graph = buildPlaybackGraph({
            context: context as unknown as AudioContext,
            analyser: analyser as unknown as AnalyserNode,
            connectDecks: () => false,
        });
        expect(graph.decksConnected).toBe(false);
        expect(graph.gainNode).toBeDefined();
    });
});
