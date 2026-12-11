// @ts-nocheck
// 空门面：遥控进度修订 hook 已移除，返回稳定的空 ref 以维持快照形状。
export function useRemoteSeekRevision(_media: any) {
    return { current: 0 };
}
