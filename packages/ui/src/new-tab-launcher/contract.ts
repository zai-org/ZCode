import type { LucideIcon } from "lucide-react";

export interface NewTabTool {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  onOpen: () => void;
}

export interface NewTabLauncherProps {
  tools: NewTabTool[];
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  remoteSessionId?: string;
  ownerTaskId?: string | null;
  supportsBrowser: boolean;
  onOpenBrowserUrl: (url: string) => void;
  onOpenFile: (path: string) => void;
}
