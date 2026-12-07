import { useState } from "react";
import { GlobeIcon } from "lucide-react";

export function VisitIcon({
  url,
  className = "size-4",
}: {
  url: string | null;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return url && failedUrl !== url ? (
    <img
      src={url}
      // 外站图标沿用浏览器标签的请求和拖拽策略。
      referrerPolicy="no-referrer"
      draggable={false}
      alt=""
      className={`${className} shrink-0 object-contain`}
      onError={() => setFailedUrl(url)}
    />
  ) : (
    <GlobeIcon className={`${className} shrink-0 text-foreground-subtle`} aria-hidden="true" />
  );
}
