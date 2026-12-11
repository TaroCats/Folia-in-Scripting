import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LYRIC_EXPORT_COMMAND_ID } from '../../../command-palette/commands/lyricExportCommands';
import ConfirmDialog from '../../../shared/ConfirmDialog';
import { clearAllData } from '../../../../services/db';
import { openCommandPaletteCommand } from '../../../../stores/useAppViewStore';
import { closeSettings } from '../../../../stores/useSettingsModalStore';
import { Button, FoldedGroup, Group, Row, Value, useSettingsKitTheme, type SettingsOptionDef } from '../kit';
import { useSettingsPage } from './settingsPageContext';
import AllSettingsTransferRows from './storage/AllSettingsTransferRows';
import ConfigTransferRows from './storage/ConfigTransferRows';
import FolderWatchGroup from './storage/FolderWatchGroup';
import SongNotesTransferRows from './storage/SongNotesTransferRows';
import { ALL_SETTINGS, BACKUP, O } from './storage/options';

// src/components/modal/settings/pages/StoragePage.tsx
// The 存储与备份 page. Cache management (media cache toggle/limit, per-category usage and clear,
// clear-all) moved into the native Scripting app's 设置 sheet, which drives the same db/asset
// services through the WKWebView cache bridge. What remains here is the folder watch and the
// backup/transfer groups, plus the lyric-export entry (kept for its Ponder hint).

export const OPTIONS: SettingsOptionDef[] = [...Object.values(O)];

const StoragePage: React.FC = () => {
    const { t } = useTranslation();
    const { isDaylight } = useSettingsKitTheme();
    const [clearingAll, setClearingAll] = useState<'no' | 'asking' | 'running'>('no');

    // Everything the app stored goes, so it starts again from an empty state — except song comments
    // (FoliaSongNotesDB), which the user chose to keep (2026-11-24); the confirm text says so.
    // Reached from the native sheet's "清空全部缓存" (same clearAllData service), and kept here as a
    // reachable fallback on the web build.
    const clearEverything = async () => {
        setClearingAll('running');
        await clearAllData();
        window.location.reload();
    };

    return (
        <>
            {/* Kept: the lyrics-cache export entry, which the Ponder lyric-export hint targets. */}
            <Group def={BACKUP}>
                <span data-ponder-lyric-export-settings-entry className="contents">
                    <Row label={t('options.lyrics')}>
                        <Button
                            onClick={() => {
                                openCommandPaletteCommand(LYRIC_EXPORT_COMMAND_ID);
                                closeSettings();
                            }}
                        >
                            {t('lyricExport.settingsEntry')}
                        </Button>
                    </Row>
                </span>
            </Group>

            <FolderWatchGroup />

            <FoldedGroup def={BACKUP}>
                <ConfigTransferRows />
                <SongNotesTransferRows />
            </FoldedGroup>

            <FoldedGroup def={ALL_SETTINGS}>
                <AllSettingsTransferRows />
            </FoldedGroup>

            <ConfirmDialog
                isOpen={clearingAll === 'asking'}
                title={t('options.clearAll')}
                description={t('options.confirmClearAll')}
                confirmVariant="danger"
                isDaylight={isDaylight}
                onConfirm={() => void clearEverything()}
                onClose={() => setClearingAll('no')}
            />
        </>
    );
};

export default StoragePage;
