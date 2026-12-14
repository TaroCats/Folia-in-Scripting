import React, { useMemo } from 'react';
import DevDebugOverlay from '../../DevDebugOverlay';
import MemoryMonitorWindow from '../../debug/MemoryMonitorWindow';
import NowPlayingToast from './NowPlayingToast';
import HifiSignalPathPanel from '../../hifi/HifiSignalPathPanel';
import type { AppOverlaysModel } from './buildAppOverlaysModel';
import { countRender } from '../../../dev/renderCount';
import { useBottomLayoutTracking } from '../../../hooks/useBottomLayoutTracking';
import { useTrackEndCountdownStore, withTrackEndCountdown } from './now-playing-toast/trackEndCountdownStore';

// Centralized app-level overlay renderer so App.tsx does not mount leaf overlays directly.
//
// The in-app (Scripting) build drives transport/progress through the NATIVE control bar, so the
// Folia in-page FloatingPlayerControls capsule is no longer mounted here. Its model entry is
// retired in buildAppOverlaysModel; keeping this renderer free of the capsule also lets the
// bundler shake the whole floating-player tree out of the shipped Web bundle.
type AppOverlaysProps = {
    model: AppOverlaysModel;
};

const AppOverlays: React.FC<AppOverlaysProps> = ({ model }) => {
    countRender('AppOverlays');
    // Keep the bottom-layout tracking alive: other surfaces (dock, card) still read it.
    useBottomLayoutTracking();
    const { debugOverlay, memoryMonitor } = model;
    // 模型里的 isNextUp 只算混音。普通曲末的倒计时每首歌翻两次，放在 App 里每翻一次整棵重渲染一遍，
    // 所以在这里读，合进卡片拿到的 props；没在倒计时就原样传下去。
    const isTrackEndCountdownActive = useTrackEndCountdownStore(state => state.active);
    const nowPlayingToast = useMemo(
        () => withTrackEndCountdown(model.nowPlayingToast, isTrackEndCountdownActive),
        [model.nowPlayingToast, isTrackEndCountdownActive],
    );

    return (
        <>
            {debugOverlay && <DevDebugOverlay {...debugOverlay} />}

            {memoryMonitor && <MemoryMonitorWindow {...memoryMonitor} />}

            {nowPlayingToast && <NowPlayingToast {...nowPlayingToast} />}

            {/* The one HiFi signal-path sheet: the badge, the controls tab tile and the palette command open it through hifiPanelStore. */}
            <HifiSignalPathPanel />
        </>
    );
};

export default React.memo(AppOverlays);
