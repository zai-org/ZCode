import { Cloud, CloudAlert, CloudOff, LoaderCircle, createLucideIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import type { RemoteConnectionPresentation } from "@/lib/remoteConnectionPresentation.js";

/**
 * 连接失败图标：云轮廓内画感叹号。
 * 原来是 Cloud 右下角叠一个 X，叉超出 16px 图标位且压在云线上，看着乱。
 * Lucide 自带的 CloudAlert 感叹号会伸出云底，也和「待处理」撞形，所以单独画：
 * 云轮廓沿用 Lucide Cloud，感叹号整体收在云内，靠红色与待处理区分。
 */
const CloudFailedIcon = createLucideIcon("CloudFailed", [
  ["path", { d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z", key: "cloud" }],
  ["path", { d: "M12 10.5v3.5", key: "bar" }],
  ["path", { d: "M12 16.5h.01", key: "dot" }],
]);

const ICONS = {
  cloud: Cloud,
  spinner: LoaderCircle,
  "cloud-off": CloudOff,
  "cloud-alert": CloudAlert,
  "cloud-x": CloudFailedIcon,
};

/** 项目行仅保留这一个状态图标位；已连接项目使用中性云。 */
export function RemoteConnectionStateIcon({
  presentation,
  project = false,
}: {
  presentation: RemoteConnectionPresentation;
  project?: boolean;
}) {
  const Icon = ICONS[presentation.icon];
  return (
    <Icon
      aria-hidden="true"
      data-remote-state-icon={presentation.icon}
      className={cn(
        "size-4 shrink-0",
        project && presentation.status === "online"
          ? "text-remote-foreground-muted"
          : presentation.foreground,
        presentation.icon === "spinner" && "animate-spin motion-reduce:animate-none",
      )}
    />
  );
}
