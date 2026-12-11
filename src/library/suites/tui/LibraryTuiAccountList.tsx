import React from 'react';
import type { LibraryAccountController } from '../../core/account/account.contract';

// src/library/suites/tui/LibraryTuiAccountList.tsx
// 在线音源/登录入口已移除：保留组件签名以维持 TUI 首页在线页签的布局契约，不渲染任何登录/账户列表 UI。

type LibraryTuiAccountListProps = {
    account: LibraryAccountController;
    isInteractive: boolean;
    accentColor: string;
    isDaylight: boolean;
    heading: React.ReactNode;
    onClose?: () => void;
};

const LibraryTuiAccountList: React.FC<LibraryTuiAccountListProps> = (_props) => null;

export default LibraryTuiAccountList;
