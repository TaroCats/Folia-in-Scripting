import React from 'react';
import type { LibraryAccountController } from '../../library/core/account/account.contract';
import type { AudioQualityPreference } from '../../types/onlineMusic';

// src/components/panelTab/AccountTab.tsx
// 在线音源/登录入口已移除：保留组件签名以维持面板账户页签的布局契约，不渲染任何登录/账户 UI。

interface AccountTabProps {
    accountController: LibraryAccountController;
    audioQuality: AudioQualityPreference;
    onAudioQualityChange: (quality: AudioQualityPreference) => void;
    onSyncData: () => void;
    isSyncing: boolean;
    onNavigateHome: () => void;
}

const AccountTab: React.FC<AccountTabProps> = (_props) => null;

export default AccountTab;
