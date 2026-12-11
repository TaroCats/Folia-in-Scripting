import { useCallback, useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import type { ProviderAccountSummary } from '../../../types/onlineMusic';
import type { LibraryAccountController } from '../../core/account/account.contract';
import type { LibraryHomeOnlineSource } from '../../core/home/homeModel.contract';
import { useLibraryAccountProviders } from '../../core/account/useLibraryAccount';
import type { BravaisHomeAccount } from './bravaisHomeModels';

// src/library/suites/bravais/useBravaisHomeAccount.ts
// 在线音源/登录入口已移除：保留账户数据的投影以维持首页窄缝的布局契约，账户入口按钮改为空操作。

const describeProviderStatus = (provider: ProviderAccountSummary, t: TFunction): string => {
    if (!provider.availability.configured) return t('libraryBravaisAccount.notConfigured');
    if (provider.requiresAccount === false) return t('home.providerNoAccount');
    if (provider.status === 'unknown' || provider.hydration === 'loading') return t('login.rowChecking');
    return provider.user?.nickname || t('libraryBravaisAccount.notSignedIn');
};

export const useBravaisHomeAccount = (account: LibraryAccountController, online: LibraryHomeOnlineSource): BravaisHomeAccount => {
    const { t } = useTranslation();
    const { providers, activeProviderId } = useLibraryAccountProviders(account);
    const current = providers.find(provider => provider.providerId === activeProviderId);
    const detail = current ? describeProviderStatus(current, t) : '';
    const nickname = current?.availability.configured && current.requiresAccount !== false ? current.user?.nickname || null : null;
    const avatarUrl = nickname ? current?.user?.avatarUrl || null : null;
    const guest = online.accountView === 'guest';
    const onOpen = useCallback((_pressed: Element | null) => {
        // 登录窗口入口已随在线音源移除。
    }, []);
    return useMemo<BravaisHomeAccount>(() => ({
        checking: online.accountView === 'resolving',
        providerId: online.providerId,
        providerLabel: online.providerLabel,
        detail,
        nickname,
        avatarUrl,
        guest,
        connectLabel: t('libraryBravaisHome.connect'),
        toggleLabel: t('home.switchOnlineProvider'),
        onOpen,
    }), [avatarUrl, detail, guest, nickname, onOpen, online.providerId, online.providerLabel, online.accountView, t]);
};
