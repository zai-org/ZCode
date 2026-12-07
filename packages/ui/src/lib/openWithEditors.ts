import type { EditorInfo } from "@zcode/shared";

const PINNED_OPEN_WITH_EDITOR_IDS = ["finder", "qspace", "qspace-pro", "explorer"] as const;

export function isFileManagerOpenTarget(editor: EditorInfo): boolean {
  return (PINNED_OPEN_WITH_EDITOR_IDS as readonly string[]).includes(editor.id);
}

export function sortInstalledEditorsForOpenWith(editors: EditorInfo[]): EditorInfo[] {
  const editorById = new Map(editors.map((editor) => [editor.id, editor]));
  const pinnedEditors = PINNED_OPEN_WITH_EDITOR_IDS.map(
    (editorId) => editorById.get(editorId) ?? null,
  ).filter((editor): editor is EditorInfo => editor !== null);
  const pinnedEditorIds = new Set<string>(PINNED_OPEN_WITH_EDITOR_IDS);
  const regularEditors = editors.filter((editor) => !pinnedEditorIds.has(editor.id));

  return [...pinnedEditors, ...regularEditors];
}

/**
 * 需要随界面语言翻译的系统文件管理器显示名，按 editor id 取文案。
 * 修复原因：main 侧 Windows 条目曾把 name 写死为「资源管理器」，英文界面的打开方式菜单仍显示中文；
 * main 拿不到 renderer 的 i18n 文案，且列表在组件挂载时只查一次，切换语言不会重新查询。
 * 所以显示名在渲染时由 UI 按 id 翻译，main 的 name 只作中性兜底。
 * Finder、QSpace 和各 IDE 名称是应用品牌名，不翻译，继续用 main 下发的 name。
 */
const LOCALIZED_EDITOR_NAME_MESSAGE_IDS: Readonly<Record<string, string>> = {
  explorer: "appHeader.editorName.explorer",
};

export function getEditorDisplayName(
  editor: { id: string; name: string },
  intl: { formatMessage: (descriptor: { id: string }) => string },
): string {
  const messageId = LOCALIZED_EDITOR_NAME_MESSAGE_IDS[editor.id];
  return messageId ? intl.formatMessage({ id: messageId }) : editor.name;
}
