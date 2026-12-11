import { isLocalLibraryAutoScanSupported } from '../../../../../services/localLibraryAutoScan';
import { option, type SettingsGroupDef } from '../../kit';

// src/components/modal/settings/pages/storage/options.ts
// The groups and options of the 存储与备份 page, declared apart from the page so the files that
// draw its rows name the same ones. Cache groups (mediaCache / cacheDetails) moved into the native
// Scripting app's settings sheet; what remains here is the folder watch and backup groups.

// Drawn only where the browser can watch a folder (FolderWatchGroup).
export const WATCH: SettingsGroupDef = { id: 'localLibraryWatch', titleKey: 'options.localLibraryWatch', available: isLocalLibraryAutoScanSupported };
export const BACKUP: SettingsGroupDef = { id: 'importExportTitle', titleKey: 'options.importExportTitle' };
// Every portable setting as one file, beside the visual config code rather than as part of it: the
// code is also the web build's OBS quick import and keeps its shape.
export const ALL_SETTINGS: SettingsGroupDef = { id: 'allSettingsTitle', titleKey: 'options.allSettingsTitle' };

export const O = {
    autoScan: option(WATCH, 'localLibraryAutoScan', 'options.localLibraryAutoScan'),
    exportConfig: option(BACKUP, 'exportConfig', 'options.exportThemeLabel'),
    importConfig: option(BACKUP, 'importConfig', 'options.importBtn'),
    // 速记簿「时刻」的导出、导入（SongNotesTransferRows）。模组那一行只在这台设备上有模组的库时画，搜索也照样列出：
    // 落到这一组时它不在，落点就是上面那一行。
    songNotes: option(BACKUP, 'songNotesTransfer', 'songNotes.transferLabel'),
    musicNotesMod: option(BACKUP, 'musicNotesModImport', 'songNotes.importModLabel'),
    allSettingsExport: option(ALL_SETTINGS, 'allSettingsExport', 'options.allSettingsExportTitle'),
    allSettingsImport: option(ALL_SETTINGS, 'allSettingsImport', 'options.allSettingsImportTitle'),
};
