import React from 'react';
import DevDebugOverlay from '../../DevDebugOverlay';
import MemoryMonitorWindow from '../../debug/MemoryMonitorWindow';
import HifiSignalPathPanel from '../../hifi/HifiSignalPathPanel';
import type { AppOverlaysModel } from './buildAppOverlaysModel';
import { countRender } from '../../../dev/renderCount';
import { useBottomLayoutTracking } from '../../../hooks/useBottomLayoutTracking';

// Centralized app-level overlay renderer so App.tsx does not mount leaf overlays directly.
//
// The in-app (Scripting) build drives transport/progress through the NATIVE control bar, so the
// Folia in-page FloatingPlayerControls capsule is no longer mounted here. Its model entry is
// retired in buildAppOverlaysModel; keeping this renderer free of the capsule also lets the
// bundler shake the whole floating-player tree out of the shipped Web bundle.
//
// The now-playing toast card (`#root > div > div.pointer-events-none.fixed.w-max.max-w-[calc(100vw-48px)].z-40 > div > button`)
// is also retired: the native bar already shows the current track, so the Web card is a
// duplicate floating control. Not rendering it removes both the element and its footprint.
type AppOverlaysProps = {
    model: AppOverlaysModel;
};

const AppOverlays: React.FC<AppOverlaysProps> = ({ model }) => {
    countRender('AppOverlays');
    // Keep the bottom-layout tracking alive: other surfaces (dock, card) still read it.
    useBottomLayoutTracking();
    const { debugOverlay, memoryMonitor } = model;

    return (
        <>
            {debugOverlay && <DevDebugOverlay {...debugOverlay} />}

            {memoryMonitor && <MemoryMonitorWindow {...memoryMonitor} />}

            {/* The one HiFi signal-path sheet: the badge, the controls tab tile and the palette command open it through hifiPanelStore. */}
            <HifiSignalPathPanel />
        </>
    );
};

export default React.memo(AppOverlays);
