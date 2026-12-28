import path from 'path';
import { fileURLToPath } from 'url';
import { type ConfigEnv, type UserConfig, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import { commandPinyinPlugin } from './dev/pinyin/commandPinyinPlugin.mjs';
import { traditionalLocalePlugin } from './dev/i18n/traditionalLocalePlugin.mjs';
import { webSourcePlugin } from './dev/sources/webSourcePlugin.mjs';
import { icuFoliaDataPlugin } from './dev/icuFolia/icuFoliaDataPlugin.mjs';
import { nebbiaStrokesPlugin } from './dev/nebbia/nebbiaStrokesPlugin.mjs';
import { normalizeBuildCommit, resolveBuildKind, resolveBuildRepo, resolveDevBuildKindOverride } from './dev/build/buildIdentity.mjs';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LYRIC_PROXY_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS,PATCH,DELETE,POST,PUT',
  'Access-Control-Allow-Headers': [
    'X-CSRF-Token',
    'X-Requested-With',
    'Accept',
    'Accept-Version',
    'Content-Length',
    'Content-MD5',
    'Content-Type',
    'Date',
    'X-Api-Version',
    'KG-Rec',
    'KG-RC',
    'KG-CLIENTTIMEMS',
    'mid',
    'x-router',
  ].join(', '),
};

const LYRIC_PROXY_IGNORED_FORWARD_HEADERS = ['host', 'connection', 'content-length', 'origin', 'referer'];

function isAllowedLyricProxyHost(hostname: string): boolean {
  return hostname === 'qq.com' || hostname.endsWith('.qq.com') ||
    hostname === 'y.gtimg.cn' ||
    hostname === 'kugou.com' || hostname.endsWith('.kugou.com') ||
    hostname === 'kgimg.com' || hostname.endsWith('.kgimg.com');
}

function setLyricProxyCorsHeaders(res: import('http').ServerResponse): void {
  Object.entries(LYRIC_PROXY_CORS_HEADERS).forEach(([key, value]) => {
    res.setHeader(key, value);
  });
}

function sendLyricProxyJson(res: import('http').ServerResponse, statusCode: number, body: unknown): void {
  setLyricProxyCorsHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function readDevRequestBody(req: import('http').IncomingMessage): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function devLyricProxyPlugin() {
  return {
    name: 'folia-dev-lyric-proxy',
    apply: 'serve' as const,
    configureServer(server: ViteDevServer) {
      server.middlewares.use(async (req, res, next) => {
        const requestUrl = new URL(req.url ?? '/', 'http://localhost');
        if (requestUrl.pathname !== '/api/lyric-proxy') {
          next();
          return;
        }

        if (req.method === 'OPTIONS') {
          setLyricProxyCorsHeaders(res);
          res.statusCode = 200;
          res.end();
          return;
        }

        const targetUrlStr = requestUrl.searchParams.get('url');
        if (!targetUrlStr) {
          sendLyricProxyJson(res, 400, { error: 'Missing url parameter' });
          return;
        }

        try {
          const targetUrl = new URL(targetUrlStr);
          if (!isAllowedLyricProxyHost(targetUrl.hostname)) {
            sendLyricProxyJson(res, 403, { error: 'Forbidden: Domain not allowed' });
            return;
          }

          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (!LYRIC_PROXY_IGNORED_FORWARD_HEADERS.includes(key.toLowerCase()) && value) {
              headers.set(key, Array.isArray(value) ? value.join(', ') : value);
            }
          }

          const hasBody = ['POST', 'PUT', 'PATCH'].includes(req.method ?? '');
          const response = await fetch(targetUrl.toString(), {
            method: req.method,
            headers,
            body: hasBody ? await readDevRequestBody(req) : undefined,
          });

          setLyricProxyCorsHeaders(res);

          res.statusCode = response.status;
          res.statusMessage = response.statusText;
          const contentType = response.headers.get('content-type');
          if (contentType) {
            res.setHeader('Content-Type', contentType);
          }

          const buffer = Buffer.from(await response.arrayBuffer());
          res.end(buffer);
        } catch (error) {
          console.error('Vite lyric proxy request failed:', error);
          sendLyricProxyJson(res, 500, { error: 'Proxy request failed', details: String(error) });
        }
      });
    },
  };
}

/*
 * Scripting 本地包的构建期裁剪：
 *   - 只用简体中文界面（脚本设置页只有中文，WebView 也不提供语言切换），其余语言包替换成空对象；
 *   - Ponder 教程层已从主界面移除，注册表替换成空表，避免把 20 多个教程目标打进 main chunk。
 * 既保留源码里的 import 结构，又让 Rolldown 不打包这些内容。在线构建与单测仍使用完整实现。
 */
function scriptingLocaleTrimPlugin(root: string) {
  const trimmedLocales = new Set(['en', 'in', 'vi']);
  const ponderStub = [
    'export const PONDER_TARGETS = {};',
    'export const PONDER_TARGET_LIST = [];',
    'export const registerPonderTarget = () => false;',
    'export const unregisterPonderTarget = () => false;',
    'export const findPonderTarget = () => null;',
    'export const ponderTargetsByCategory = () => [];',
    'export const resolveHoveredPonderTarget = () => null;',
  ].join('\n');
  // 扫描 src 中实际引用的 lucide 图标名，把 dynamicIconImports 裁剪成只含这些图标。
  // lucide-react 本身不导出裁剪入口；这能在本地 WebView 包里省掉 ~1600 个未使用的图标 loader。
  const pascal = (key: string) => key.replace(/(?:^|-)(\w)/g, (_, char: string) => char.toUpperCase());
  const readTree = (dir: string, out: string[]) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'locales' && entry.name !== 'node_modules') readTree(full, out);
      } else if (/\.(ts|tsx|js|jsx|json|css)$/.test(entry.name)) {
        out.push(fs.readFileSync(full, 'utf8'));
      }
    }
  };
  let iconSource = '';
  { const parts: string[] = []; readTree(path.join(root, 'src'), parts); iconSource = parts.join('\n'); }
  const lucideDynamicId = path.resolve(root, 'node_modules/lucide-react/dist/esm/dynamicIconImports.mjs');
  let lucideTrimmed: string | null = null;
  const buildLucideTrimmed = () => {
    if (lucideTrimmed !== null) return lucideTrimmed;
    const raw = fs.readFileSync(lucideDynamicId, 'utf8');
    const entries = [...raw.matchAll(/^\s*"([^"]+)": \(\) => import\('([^']+)'\),?$/gm)].map(m => ({ key: m[1]!, target: m[2]! }));
    const kept = entries.filter(({ key }) => {
      const name = pascal(key);
      return new RegExp(`\\b${name}(?:Icon|Lucide)?\\b|\\bLucide${name}\\b`).test(iconSource)
        || iconSource.includes(`'${key}'`) || iconSource.includes(`"${key}"`);
    });
    lucideTrimmed = `const dynamicIconImports = {\n${kept.map(({ key, target }) => `  ${JSON.stringify(key)}: () => import(${JSON.stringify(target)})`).join(',\n')}\n};\nexport default dynamicIconImports;\n`;
    console.info(`[scripting-trim] lucide icons kept ${kept.length}/${entries.length}`);
    return lucideTrimmed;
  };
  return {
    name: 'folia-scripting-locale-trim',
    enforce: 'pre' as const,
    resolveId(source: string) {
      // Scripting 宿主不提供本地音乐文件导入；HiFi 本地源规格读取用不到完整的 music-metadata。
      // 保留同名导出，返回空 format 让调用方走已有的降级分支。
      if (source === 'music-metadata') return '\0scripting-music-metadata';
      return null;
    },
    load(id: string) {
      if (id === '\0scripting-music-metadata') {
        return 'export const parseBlob = async () => ({ format: {} });\nexport const parseBuffer = async () => ({ format: {} });\nexport default { parseBlob, parseBuffer };\n';
      }
      const file = id.split('?')[0].replace(/\\/g, '/');
      if (file.endsWith('/src/components/perfCheck/PerfCheckOffer.tsx')) {
        return 'const PerfCheckOffer = () => null;\nexport default PerfCheckOffer;\n';
      }
      if (file.endsWith('/src/components/app/PlayerPanel.tsx')) {
        // Scripting 的控制由原生播放器与设置页提供，Web 不渲染右侧控制面板。
        return 'const PlayerPanel = () => null;\nexport default PlayerPanel;\n';
      }
      if (file.endsWith('/src/components/UnifiedPanel.tsx')) {
        return 'const UnifiedPanel = () => null;\nexport default UnifiedPanel;\n';
      }
      if (file.endsWith('/src/components/app/player-panel/usePlayerPanelModel.ts')) {
        return 'const EMPTY_PANEL_MODEL = { panelProps: {} };\nexport const usePlayerPanelModel = () => EMPTY_PANEL_MODEL;\n';
      }
      if (file.endsWith('/src/components/panelTab/ThemeQuickEditor.tsx')) {
        return 'const ThemeQuickEditorHost = () => null;\nexport default ThemeQuickEditorHost;\n';
      }
      if (file.endsWith('/src/components/WindowControls.tsx')) {
        return 'const WindowControls = () => null;\nexport default WindowControls;\n';
      }
      if (file.endsWith('/src/components/command-palette/commands/settingsCommands.ts')) {
        return [
            "import type { CommandPaletteCommand } from '../types';",
            "import { nowPlayingCardPositionCommand } from './nowPlayingCardPositionCommand';",
            "import { sleepTimerCommand } from './sleepTimerCommand';",
            "import { subtitleSettingsCommand } from './subtitleSettingsCommand';",
            "import { lyricExportCommands } from './lyricExportCommands';",
            'export const settingsCommands: CommandPaletteCommand[] = [',
            '    sleepTimerCommand,',
            '    nowPlayingCardPositionCommand,',
            '    subtitleSettingsCommand,',
            '    ...lyricExportCommands,',
            '];',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/command-palette/sourceSwitchCommandsInstaller.ts')) {
        return 'export const runSourceSwitch = async () => {};\nexport const buildInstalledSourceSwitchCommands = () => [];\nexport const installSourceSwitchCommands = () => {};\n';
      }
      if (file.endsWith('/src/services/localMusicService.ts')) {
        return [
            'export const EMBEDDED_METADATA_VERSION = 7;',
            "export const LOCAL_MUSIC_UPDATED_EVENT = 'folia-local-music-updated';",
            "export const LOCAL_MUSIC_SCAN_PROGRESS_EVENT = 'folia-local-music-scan-progress';",
            'export class LocalFolderUnavailableError extends Error {}',
            'export class LocalFolderAccessLostError extends LocalFolderUnavailableError {}',
            "export async function querySavedHandlePermission() { return 'denied'; }",
            'export function extractMetadataFromFilename() { return {}; }',
            'export async function importFolder() { return []; }',
            'export async function importDirectoryHandle() { return []; }',
            'export async function matchLyrics() { return null; }',
            'export async function deleteLocalSong() {}',
            'export async function getAudioFromLocalSong() { return null; }',
            'export async function getFileFromLocalSong() { return null; }',
            'export async function getLocalSongArrayBuffer() { return null; }',
            'export async function ensureLocalSongCoverAsset(song) { return song; }',
            'export async function getAudioFromFile() { return ""; }',
            'export async function deleteSongsByIds() {}',
            'export async function removeImportedRoot() {}',
            'export async function probeLocalRootAccess() { return []; }',
            "export async function reauthorizeLocalRoot() { return 'failed'; }",
            'export async function resyncFolder() { return []; }',
            'export async function resyncAllFolders() { return []; }',
            'export async function clearFolderIgnore() {}',
            'export async function deleteFolderSongs() {}',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/services/sync/syncCoordinator.ts')) {
        return [
            'export const initializeSyncCoordinator = () => {};',
            'export const syncNow = async () => null;',
            'export const testSyncProviderConnection = async () => ({ ok: false });',
            'export const pullRemoteVisualSettings = async () => null;',
            'export const exportSyncLibraryBundle = async () => null;',
            'export const isSyncLibraryExportBundle = () => false;',
            'export const importSyncLibraryBundle = async () => null;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/services/sync/syncConfig.ts')) {
        return [
            'const EMPTY_SYNC_CONFIG = {};',
            'const EMPTY_SYNC_STATUS = {};',
            'export const getSyncConfig = () => EMPTY_SYNC_CONFIG;',
            'export const saveSyncConfig = () => {};',
            'export const isSyncConfigured = () => false;',
            'export const getSyncStatus = () => EMPTY_SYNC_STATUS;',
            'export const setSyncStatus = () => {};',
            'export const subscribeSyncConfig = () => () => {};',
            'export const subscribeSyncStatus = () => () => {};',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/services/sync/syncRepository.ts')) {
        return [
            'export const fetchRemoteSyncState = async () => null;',
            'export const fetchRemoteSettingsIfNewer = async () => null;',
            'export const pushRemoteSettings = async () => {};',
            'export const getSyncedThemeForSong = async () => null;',
            'export const saveSyncedThemeForSong = async () => {};',
            'export const pushMissingLocalThemesToRemote = async () => {};',
            'export const listAllRemoteThemeRecords = async () => [];',
            'export const mergeLocalThemesIntoRecords = async () => {};',
            'export const saveSyncLibraryBundleToLocalCache = async () => {};',
            'export const pushSyncLibraryBundleToRemote = async () => {};',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/modal/UserGuideModal.tsx')) {
        // Scripting WebView 里不展示 Ponder 教程层。
        return 'export const UserGuideModal = () => null;\n';
      }
      if (
        file.endsWith('/src/components/obs/ObsBrowserSourceApp.tsx')
        || file.endsWith('/src/components/obs/ObsNowPlayingSourceApp.tsx')
        || file.endsWith('/src/components/obs/ObsPlayerCapSourceApp.tsx')
        || file.endsWith('/src/components/remote/RemoteControlApp.tsx')
        || file.endsWith('/src/components/perfCheck/PerfCheckApp.tsx')
      ) {
        // Scripting WebView 只加载主界面，不挂载 OBS / 远程控制 / 性能检查窗口。
        return 'const Stub = () => null;\nexport default Stub;\n';
      }
      if (file.endsWith('/src/components/perfCheck/openPerfCheck.ts')) {
        return 'export const openPerfCheck = () => false;\n';
      }
      if (file.endsWith('/src/mods/runtime/mainWindowStart.ts')) {
        // Scripting WebView 没有 window.electron.mods，模组客户端与宿主桥接都不会启动。
        return 'export const startFoliumForMainWindow = async () => {};\nexport const noteFoliumFirstScreenMounted = () => {};\n';
      }
      if (file.endsWith('/src/mods/folium/registries/homeTabs.ts')) {
        return [
            "import { create } from 'zustand';",
            'export const useFoliumHomeTabStore = create(() => ({ activeId: null }));',
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const homeTabsRegistry = { name: 'homeTabs', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            'export const closeFoliumHomeTab = () => useFoliumHomeTabStore.setState({ activeId: null });',
            'export const selectFoliumHomeTab = () => false;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/tunings.tsx')) {
        return [
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const tuningsRegistry = { name: 'tunings', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            'const EMPTY_TUNINGS = Object.freeze({});',
            'export const readFoliumTunings = () => EMPTY_TUNINGS;',
            'export const useFoliumTunings = () => EMPTY_TUNINGS;',
            'export const FoliumTuningCards = () => null;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/visualizers.tsx')) {
        return [
            'export const foliumVisualizerMode = (id) => `mod:${id}`;',
            'export const useFoliumVisualizerSettings = () => null;',
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const visualizersRegistry = { name: 'visualizers', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/backgrounds.tsx')) {
        return [
            'export const foliumBackgroundMode = (id) => `mod:${id}`;',
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const backgroundsRegistry = { name: 'backgrounds', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/stageLayers.tsx')) {
        return [
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const stageLayersRegistry = { name: 'stageLayers', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            'export const FoliumStageLayerSlot = () => null;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/remoteActions.ts')) {
        return [
            'const EMPTY_ENTRIES = Object.freeze([]);',
            "export const remoteActionsRegistry = { name: 'remote.actions', register() { throw new Error('mods unavailable'); }, unregister() {}, unregisterAll() {}, get() { return null; }, list() { return EMPTY_ENTRIES; }, subscribe() { return () => {}; } };",
            "export const registerRemoteActions = () => { throw new Error('mods unavailable'); };",
            'export const subscribeRemoteActions = () => () => {};',
            'export const resolveRemoteActions = () => [];',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/folium/registries/globalShortcutCommands.ts')) {
        return [
            'const EMPTY_IDS = new Set();',
            'export const getFoliumGlobalShortcutCommandIds = () => EMPTY_IDS;',
            'export const useFoliumGlobalShortcutCommandIds = () => EMPTY_IDS;',
            'const EMPTY_SHORTCUTS = { commands: [], missing: [], describeMissing: () => null };',
            'export const useFoliumGlobalShortcutCommands = () => EMPTY_SHORTCUTS;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/runtime/queue/queueReplaceUndo.ts')) {
        return [
            "import { create } from 'zustand';",
            'export const useFoliumQueueUndoStore = create(() => ({ modId: null }));',
            'export const setFoliumQueueUndoWriter = () => {};',
            'export const holdFoliumQueueUndo = () => {};',
            'export const promptFoliumQueueReplaced = () => {};',
            'export const undoFoliumQueueReplace = () => false;',
            'export const resetFoliumQueueUndoForTest = () => {};',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/mods/runtime/clientLoader.ts')) {
        // Scripting WebView 没有 window.electron.mods，模组客户端不会加载，音源/扩展注册表也无需打包。
        return [
            'export const FOLIUM_START_LIMIT_MS = 5000;',
            'export const reconcileFoliumClients = async () => {};',
            'export const initFoliumClients = async () => {};',
            'export const isFoliumSourceMod = (mod) => mod.kind === "source";',
            'export const startsIn = () => false;',
            'export const foliumSourceClientsSettled = async () => {};',
            'export const onFoliumClientStarted = () => () => {};',
            'export const getFoliumClientStart = () => undefined;',
            'export const foliumModName = (modId) => modId;',
            'export const getFoliumModList = () => null;',
            'export const onFoliumModListChanged = () => () => {};',
            'export const isFoliumClientActive = () => false;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/command-palette/commands/modsCommands.ts')) {
        // Scripting 没有模组系统，相关命令仅桌面 Electron 可用。
        return 'export const modsCommands = [];\n';
      }
      if (file.endsWith('/src/components/qishui-retired/QishuiRetiredPrompt.tsx')) {
        return 'export const QishuiRetiredPrompt = () => null;\n';
      }
      if (file.endsWith('/src/library/app/useLibraryAccountController.ts')) {
        // Scripting 未配置网易云/QQ/酷狗音源，在线账户控制器退化为空快照。
        return [
            'const SNAPSHOT = {',
            "    providers: [],",
            "    activeProviderId: 'netease',",
            '    login: null,',
            '    pendingSwitch: null,',
            "    logout: { status: 'idle' },",
            "    sync: { status: 'idle', providerId: null },",
            '    lastLoginCompletion: null,',
            '    setup: null,',
            '};',
            "const unavailable = async (providerId) => ({ status: 'unavailable', providerId, reason: 'not-configured' });",
            'const controller = {',
            '    getSnapshot: () => SNAPSHOT,',
            '    subscribe: () => () => {},',
            '    dispose: () => {},',
            '    selectProvider: unavailable,',
            '    requestSwitch: unavailable,',
            '    startLogin: unavailable,',
            "    confirmSwitch: async (requestId) => ({ status: 'stale', requestId }),",
            "    cancelSwitch: (requestId) => ({ status: 'stale', requestId }),",
            "    closeLogin: () => ({ status: 'closed' }),",
            '    restartLocalService: unavailable,',
            "    buildLoginDiagnosticReport: async () => ({ status: 'unavailable' }),",
            "    completeFormLogin: async () => ({ status: 'unavailable' }),",
            "    submitFormLogin: async () => ({ status: 'unavailable' }),",
            "    logout: async () => ({ status: 'unavailable' }),",
            "    syncAccount: async () => ({ status: 'unavailable' }),",
            "    openSetup: async () => ({ status: 'unavailable' }),",
            "    runSetupAction: async () => ({ status: 'unavailable' }),",
            '    finishSetup: async () => {},',
            '};',
            'export const useLibraryAccountController = () => controller;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/library/core/account/useLibraryAccount.ts')) {
        return [
            "const SNAPSHOT = { providers: [], activeProviderId: 'netease', login: null, pendingSwitch: null, logout: { status: 'idle' }, sync: { status: 'idle', providerId: null }, lastLoginCompletion: null, setup: null };",
            'export const useLibraryAccountSelector = (controller, selector) => selector(controller.getSnapshot());',
            'export const selectAccountSyncPending = () => false;',
            'export const selectAccountSyncProviderId = () => null;',
            'export const translateLoginSelfCheck = () => null;',
            "export const translateProviderSwitch = (t, request, providers) => ({ request, title: '', description: '' });",
            "export const resolveLoginSessionReportRoute = () => ({ kind: 'none' });",
            'export const useLibraryAccountLogin = () => null;',
            'export const useLibraryAccountPendingSwitch = () => null;',
            'const EMPTY_PROVIDERS = { providers: [], activeProviderId: \'netease\' };',
            'export const useLibraryAccountProviders = () => EMPTY_PROVIDERS;',
            'const EMPTY_ACCOUNT_VIEW = { snapshot: SNAPSHOT, pendingSwitch: null };',
            'export const useLibraryAccount = () => EMPTY_ACCOUNT_VIEW;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/DevDebugOverlay.tsx') || file.endsWith('/src/components/debug/MemoryMonitorWindow.tsx')) {
        return 'const Stub = () => null;\nexport default Stub;\n';
      }
      if (file.endsWith('/src/stores/useScratchpadStore.ts')) {
        // Scripting Web 版本不提供速记簿；保留同名导出，让其余界面里的调用退化为空操作。
        return [
            "import { create } from 'zustand';",
            "export const SCRATCHPAD_STORAGE_KEY = 'folia_scratchpad_entries';",
            'export const SCRATCHPAD_CAPACITY = 1000;',
            "const EMPTY_STATE = { entries: [], open: false, covered: false, expanded: false, tab: 'notes', setOpen() {}, setCovered() {}, setTab() {}, setExpanded() {}, clear() {}, add() { return { added: 0, duplicates: 0, rejected: 0 }; } };",
            'export const useScratchpadStore = create(() => EMPTY_STATE);',
            'export const collectToScratchpad = () => ({ added: 0, duplicates: 0, rejected: 0 });',
            'export const toggleScratchpad = () => {};',
            'export const openScratchpadQueueCanvas = () => {};',
            'export const toScratchpadSong = (song) => song;',
            'export const appendScratchpadEntries = (entries) => ({ entries, result: { added: 0, duplicates: 0, rejected: 0 } });',
            "export const scratchpadGroupKey = () => '';",
            'export const groupScratchpadEntries = () => [];',
            'export const moveWithinGroup = (entries) => entries;',
            'export const parseStoredScratchpad = () => [];',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/stores/useScratchpadSettingsStore.ts')) {
        return [
            "import { create } from 'zustand';",
            'export const SCRATCHPAD_HANDLE_POSITION_DEFAULT = 0;',
            "export const SCRATCHPAD_HANDLE_STYLES = ['strip', 'line', 'dot', 'shapes'];",
            "export const SCRATCHPAD_HANDLE_STYLE_DEFAULT = 'strip';",
            'export const isScratchpadHandleStyle = (value) => SCRATCHPAD_HANDLE_STYLES.includes(value);',
            'export const SCRATCHPAD_HANDLE_STYLE_LABEL_KEYS = {};',
            "const EMPTY_STATE = { showHandle: false, handlePosition: 0, handleStyle: 'strip', setShowHandle() {}, setHandlePosition() {}, setHandleStyle() {}, toggleShowHandle() {} };",
            'export const useScratchpadSettingsStore = create(() => EMPTY_STATE);',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/app/scratchpad/ScratchpadHost.tsx') || file.endsWith('/src/components/app/scratchpad/ScratchpadHandleRest.tsx')) {
        return 'const Stub = () => null;\nexport default Stub;\n';
      }
      if (file.endsWith('/src/components/app/scratchpad/useScratchpadPlayback.ts')) {
        return [
            'const EMPTY_PORT = Object.freeze({});',
            'export const useScratchpadPlayback = () => EMPTY_PORT;',
            'export const useScratchpadQueuePort = () => EMPTY_PORT;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/song-notes/SongNoteProgress.tsx')) {
        return [
            'export const SongNoteMarks = () => null;',
            'export const SongNotePinHost = () => null;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/song-notes/useSongNoteTagCards.ts')) {
        return [
            'const EMPTY_CARDS = Object.freeze([]);',
            'export const songNoteTagOfCard = () => null;',
            'export const useSongNoteTagCards = () => EMPTY_CARDS;',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/song-notes/songNoteNavigation.ts')) {
        return 'export const openSongComments = () => {};\nexport const openSongNoteTag = () => {};\n';
      }
      if (file.endsWith('/src/components/song-notes/songNotePin.ts')) {
        return [
            "import { create } from 'zustand';",
            'export const useSongNotePinStore = create(() => ({ pending: null, blurClosedAt: 0 }));',
            'export const playingNoteSong = () => null;',
            'export const markSongMoment = () => {};',
            'export const openSongNotePin = () => {};',
            'export const closeSongNotePin = () => {};',
            '',
        ].join('\n');
      }
      if (file.endsWith('/src/components/command-palette/commands/scratchpadCommands.ts')) {
        return 'export const scratchpadCommands = [];\n';
      }
      if (file.endsWith('/src/components/command-palette/commands/songNoteCommands.ts')) {
        return 'export const songNoteCommands = [];\n';
      }
      if (file.endsWith('/src/components/command-palette/songNoteTagCommandsInstaller.ts')) {
        return 'export const installSongNoteTagCommands = () => {};\n';
      }
      if (file.endsWith('/src/components/modal/settings/pages/storage/SongNotesTransferRows.tsx')) {
        return 'export const SongNotesTransferRows = () => null;\n';
      }
      const match = /\/src\/i18n\/locales\/([^/]+)\.ts$/.exec(file);
      if (match && match[1] === 'zh-CN') {
        // Scripting Web 不提供速记簿 / 歌曲时刻，连语言包里的相关文案也裁掉。
        const source = fs.readFileSync(file, 'utf8')
            .replace(/export\s+default\s+/, 'return ')
            .replace(/\s+as\s+const\s*;?\s*$/, ';');
        const prune = (value: any): any => {
          if (Array.isArray(value)) return value.map(prune);
          if (value && typeof value === 'object') {
            const out: Record<string, any> = {};
            for (const [key, child] of Object.entries(value)) {
              if (/scratchpad|songNotes|song-notes|grid-collect-filtered/i.test(key)) continue;
              out[key] = prune(child);
            }
            return out;
          }
          return value;
        };
        const locale = new Function(source)();
        return `export default ${JSON.stringify(prune(locale))};`;
      }
      if (match && trimmedLocales.has(match[1])) {
        return 'export default {};';
      }
      if (file.endsWith('/src/components/ponder/ponderRegistry.ts')) {
        return ponderStub;
      }
      if (file.endsWith('/lucide-react/dist/esm/dynamicIconImports.mjs')) {
        return buildLucideTrimmed();
      }
      return null;
    },
  };
}

export default async function viteConfig(_config: ConfigEnv): Promise<UserConfig> {
  let commitHash = '';
  if (process.env.VERCEL_GIT_COMMIT_SHA) {
    commitHash = process.env.VERCEL_GIT_COMMIT_SHA.substring(0, 7);
  } else {
    try {
      commitHash = execSync('git rev-parse --short HEAD').toString().trim();
    } catch (e) {
      console.warn('Could not get commit hash:', e);
      commitHash = 'unknown, probably dev version';
    }
  }

  let gitBranch = '';
  if (process.env.VERCEL_GIT_COMMIT_REF) {
    gitBranch = process.env.VERCEL_GIT_COMMIT_REF;
  } else {
    try {
      gitBranch = execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
    } catch (e) {
      console.warn('Could not get git branch:', e);
      gitBranch = 'unknown';
    }
  }

  let commitSuffix = '';
  const canResolveCommitName = /^[0-9a-f]{7,40}$/i.test(commitHash) && !/^0+$/.test(commitHash);
  if (canResolveCommitName) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`https://namoe.izuna.top/api/namoe?hash=${commitHash}`, {
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (res.ok) {
        const data = await res.json() as { name?: string };
        if (data?.name) {
          commitSuffix = `/${data.name}`;
        }
      }
    } catch (e) {
      // Ignore errors during fetch to prevent build failure
    }
  }
  if (process.env.REQUIRE_COMMIT_NAME === 'true' && canResolveCommitName && !commitSuffix) {
    throw new Error(`Could not resolve the commit name for ${commitHash}`);
  }

  // 本地 WebView 打包模式：前端从本机 HttpServer 加载，不需要 code-split（那只会把一次本地读取
  // 拆成几千次模块请求）。复用 FOLIA_NO_PWA 开关：本地构建本来就关 PWA，两个诉求是同一场景。
  // 单入口 + codeSplitting:false 让 Rolldown 把所有动态 import 内联进一个主 JS chunk，
  // lucide 的动态图标也不再各自成 1600 个小文件。Worker 是独立 bundle，不受影响。
  const localBundle = process.env.FOLIA_NO_PWA === 'true';

  // 请求 AMLL 官方 API 时 UA 里的构建身份，见 dev/build/buildIdentity.mjs
  const buildRepo = resolveBuildRepo(process.env, () => execSync('git remote get-url origin', { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  const buildCommit = normalizeBuildCommit(commitHash);
  // 官方 / 自部署 / 非官方：设置里的版本号、扫码诊断报告和反馈入口都会读它
  // 开发服务器可以用 FOLIA_DEV_BUILD_KIND 钉住（Playwright 用）；vite build 不认这个变量。
  const buildKind = resolveDevBuildKindOverride(_config.command, process.env) ?? resolveBuildKind(process.env);

  const appVersionLabel = process.env.APP_VERSION_LABEL?.trim() || 'Realeco';
  const appReleaseChannel = process.env.APP_RELEASE_CHANNEL?.trim().toLowerCase() || 'realeco';
  const dockerStackVersion = process.env.DOCKER_STACK_VERSION?.trim() || '';

  // The /__folia_cover/ route (public/folia-cover-sw.js) runs inside the PWA worker instead of as a
  // worker of its own: a scope holds one registration, so a second script at '/' replaced sw.js and
  // left the precache with nothing to serve it offline. The query is the file's content hash: an edit
  // to it alone still changes sw.js, and the new copy is not taken from the HTTP cache (imported
  // scripts go through it under the default updateViaCache).
  const localCoverWorkerImport = `folia-cover-sw.js?v=${createHash('sha256')
    .update(fs.readFileSync(path.resolve(__dirname, 'public/folia-cover-sw.js')))
    .digest('hex')
    .slice(0, 12)}`;

  return {
    base: process.env.ELECTRON === 'true' ? './' : '/',
    worker: {
      format: 'es',
      ...(localBundle ? { plugins: () => [scriptingLocaleTrimPlugin(process.cwd())] } : {}),
    },
    optimizeDeps: {
      // The app's own pages only. Left to its default (every **/*.html under the root) the startup
      // dep scan also crawls each git worktree under .claude/worktrees, a whole copy of the app apiece.
      entries: ['*.html'],
      // Only metadataParser.worker.ts imports music-metadata, and the startup dep scan does not
      // follow worker entries. Left out, the first local import discovers it at runtime, Vite
      // re-optimizes, and every open page is force-reloaded ("optimized dependencies changed").
      include: ['music-metadata'],
    },
    build: {
      rollupOptions: {
        input: localBundle
          ? { main: 'index.html' }
          : {
              main: 'index.html',
              stageClient: 'stage-client.html',
              modExport: 'mod-export.html',
            },
        output: {
          // Rolldown ignores manualChunks once codeSplitting is set, so every manual split lives here.
          //
          // 本地构建（FOLIA_NO_PWA=true）：过去用 codeSplitting:false 把所有动态 import 内联进一个
          // 主 chunk，避免几千次本机模块请求。代价是 icu-folia 的 jieba 词库（349k 词，~5MB，
          // 本该是 import() 懒加载）被一起内联，主 JS 涨到 17MB，而这批词只在显示中文歌词分词时
          // 才用得到。现在本地构建也开 codeSplitting，用两个 group 精确控制：
          //   1. 词库虚拟模块单独成 chunk，恢复按需加载（主 JS 17MB → ~12MB，功能零损失）；
          //   2. 其余所有模块用 catch-all 收拢进单一 main chunk，保持"单 chunk、少请求"的初衷，
          //      不会像在线构建那样把 1600 个 lucide 图标拆成 1600 个文件。
          // 在线构建保留原分组（PWA precache 对单文件大小有限制）。
          codeSplitting: localBundle ? {
            groups: [
              {
                name: 'icu-folia-data',
                // 虚拟模块 resolve 后的 id 带 \0 前缀：\0virtual:icu-folia-dict / -hmm
                test: /virtual:icu-folia-(dict|hmm)/,
                priority: 2,
              },
              // 仅被 React.lazy 的歌词/可视化样式动态引用的大型渲染库，独立成按需 chunk，
              // 避免首屏加载时解析 2MB+ 的 WebGL/3D 代码（RemoteResource 同步仍需拷贝文件，
              // 但数量只有 2 个，不会像 lucide 图标那样拆成上千个小文件）。
              {
                name: 'pixi-runtime',
                test: /[\\/]node_modules[\\/]pixi\.js[\\/]/,
                priority: 3,
              },
              {
                name: 'three-runtime',
                test: /[\\/]node_modules[\\/]three[\\/]/,
                priority: 3,
              },
              // Catch-all：高优先级组先捕获词库，剩下的全部进 main。priority 最低。
              { name: 'main', test: /.*/, priority: 1 },
            ],
          } : {
            groups: [
              // three.js is a large dependency used only by the diorama 3D visualizer. Split it into its
              // own chunk so it doesn't bloat the main bundle past the PWA precache size limit (each file
              // must stay under workbox.maximumFileSizeToCacheInBytes to be cached for offline use).
              { name: 'three', test: /[\\/]node_modules[\\/]three[\\/]/ },
              // lucide's dynamicIconImports (folium.ui.icon, theme lyricsIcons) makes every icon a dynamic
              // entry, so rolldown gives each icon a chunk of its own - the ones the app imports by name
              // too, which turns them into ~200 single-file startup requests the precache leaves out.
              // An icon referenced by more than its own loader is one the app imports: keep those in
              // one ordinary chunk.
              {
                name: 'lucide-icons',
                test: /[\\/]node_modules[\\/]lucide-react[\\/]dist[\\/]esm[\\/]icons[\\/]/,
                minShareCount: 2,
              },
            ],
          },
          // Icons only reachable through dynamicIconImports stay one chunk each (~1600 of them), loaded
          // when a mod or a theme's lyricsIcons asks for that icon. They live in one directory so the
          // PWA precache can leave them out; workbox.runtimeCaching keeps the ones that get used.
          chunkFileNames(chunk) {
            return chunk.moduleIds.some(id => id.includes('/node_modules/lucide-react/dist/esm/icons/'))
              && chunk.moduleIds.length === 1
              ? 'assets/folium-icons/[name]-[hash].js'
              : 'assets/[name]-[hash].js';
          },
        },
      },
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
      watch: {
        // Build output and model weights are not sources, and watching them breaks packaging: the
        // watcher opens a handle on every directory it finds, and electron-builder packages by
        // extracting Electron into release/win-unpacked.tmp and renaming it to release/win-unpacked.
        // On Windows that rename fails with EPERM while anything holds the directory - so a dev
        // server left running in another terminal kills every `npm run build:electron`.
        // .claude holds the git worktrees of parallel sessions, each a full checkout of the repo:
        // watched, they cost one handle per file (hundreds of thousands on Windows), and setting
        // those up starves the dev server for minutes before it answers the first page.
        // dist-mods/ is the build output of the source mods (dev/sources/build.mjs --watch rewrites it); the app's
        // main process reloads it, the page never imports it.
        ignored: ['**/release/**', '**/models/**', '**/.claude/**', '**/dist-mods/**'],
      },
    },
    plugins: [
      devLyricProxyPlugin(),
      commandPinyinPlugin(),
      ...(localBundle ? [scriptingLocaleTrimPlugin(process.cwd())] : []),
      traditionalLocalePlugin(),
      webSourcePlugin(),
      icuFoliaDataPlugin(),
      nebbiaStrokesPlugin(),
      react(),
      ...(process.env.FOLIA_NO_PWA === 'true' ? [] : [VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg'],
        devOptions: {
          enabled: true
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 5000000,
          importScripts: [localCoverWorkerImport],
          // Docker serves this file dynamically; it must never be pinned in the PWA precache.
          // The cover route is stored with the worker script itself, so precaching it is redundant.
          globIgnores: ['**/runtime-config.js', '**/assets/folium-icons/**', '**/folia-cover-sw.js'],
          runtimeCaching: [{
            // Per-icon chunks load on demand. Their names are content-hashed, so an icon cached on
            // first use can be served as-is when the app later starts offline.
            urlPattern: /\/assets\/folium-icons\/[^/]+\.js$/,
            handler: 'CacheFirst',
            options: {
              cacheName: 'folia-lucide-icons',
              expiration: { maxEntries: 400 },
            },
          }],
          // API navigations must reach the deployment platform instead of the SPA shell. Opening a
          // local cover in its own tab is a navigation too, and the cover route already answers it.
          navigateFallbackDenylist: [/^\/api(?:\/|$)/, /^\/__folia_cover\//]
        },
        manifest: {
          name: 'Folia Music',
          short_name: 'Folia',
          description: 'A beautiful AI-themed music player',
          theme_color: '#09090b',
          background_color: '#09090b',
          display: 'standalone',
          icons: [
            {
              src: 'icon.svg',
              sizes: '512x512',
              type: 'image/svg+xml',
              purpose: 'any maskable'
            }
          ]
        }
      })]),
    ],
    define: {
      '__COMMIT_HASH__': JSON.stringify(commitHash + commitSuffix),
      '__GIT_BRANCH__': JSON.stringify(gitBranch),
      '__BUILD_REPO__': JSON.stringify(buildRepo),
      '__BUILD_COMMIT__': JSON.stringify(buildCommit),
      '__BUILD_KIND__': JSON.stringify(buildKind.kind),
      '__BUILD_HOST__': JSON.stringify(buildKind.host ?? ''),
      '__APP_VERSION__': JSON.stringify(JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf-8')).version),
      '__APP_VERSION_LABEL__': JSON.stringify(appVersionLabel),
      '__APP_RELEASE_CHANNEL__': JSON.stringify(appReleaseChannel),
      '__DOCKER_STACK_VERSION__': JSON.stringify(dockerStackVersion),
      '__SCRIPTING_WEB_ONLY__': JSON.stringify(localBundle),
    },
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
        // 音源模组共用的纯函数（packages/folium-source-kit），宿主和 sources/ 都从包的入口取。
        '@folia/folium-source-kit': path.resolve(__dirname, './packages/folium-source-kit/src/index.ts'),
      }
    }
  };
}
