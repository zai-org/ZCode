/**
 * new-tab-launcher 模块清单（architecture-governance managed 模块）。
 * 层：ui。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const newTabLauncherModule = {
  id: "new-tab-launcher",
  requires: ["ui", "shared", "plugin-ui"],
  provides: ["new-tab-launcher"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
