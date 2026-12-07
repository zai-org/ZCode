import type { NewTabLauncherProps } from "@/new-tab-launcher/contract.js";

/** 壳层注入现有打开回调；模块不提交标签或写入浏览访问记录。 */
export function exampleNewTabLauncher(props: NewTabLauncherProps): NewTabLauncherProps {
  return { ...props, tools: props.tools.filter((tool) => Boolean(tool.id)) };
}
