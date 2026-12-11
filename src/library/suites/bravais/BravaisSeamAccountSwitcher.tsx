import React from 'react';
import type { BravaisHomeAccount } from './bravaisHomeModels';

// src/library/suites/bravais/BravaisSeamAccountSwitcher.tsx
// 在线音源/登录入口已移除：保留组件签名以维持首页窄缝布局契约，不渲染任何登录/切换 UI。

const BravaisSeamAccountSwitcher: React.FC<{
    account: BravaisHomeAccount;
    compact: boolean;
    measure?: boolean;
}> = (_props) => null;

export default BravaisSeamAccountSwitcher;
