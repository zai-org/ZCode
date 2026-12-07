export const moduleDefinition = {
  id: "managed-worktree-ui",
  requires: [
    "services",
    "shared",
    "ui",
    "conversation-user-input-presentation",
    "settings-scope",
    "resource-manager",
  ],
  provides: [
    "worktree-run-location",
    "fork-destination",
    "managed-worktree-descriptor",
    "worktrees-settings-section",
  ],
} as const;
