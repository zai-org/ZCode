import { Folder, Folders, type LucideProps } from "lucide-react";

// 图标只表达目录数量；展开状态由折叠控件表达，避免侧栏与顶部语义不一致。
export function ProjectFolderIcon({ rootCount, ...props }: LucideProps & { rootCount: number }) {
  const Icon = rootCount > 1 ? Folders : Folder;
  return <Icon {...props} />;
}
