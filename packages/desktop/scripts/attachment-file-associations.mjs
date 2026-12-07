// 「用 ZCode 打开」向系统登记的附件类型，打包配置和主进程共用这一份。
// 范围按输入框能识别、能预览的附件类型定（docs/desktop/open-file-with-zcode.md），
// 不登记代码文件等任意扩展名，避免挤进每种文件的「打开方式」列表。
export const ATTACHMENT_FILE_ASSOCIATION_GROUPS = [
  { name: "PDF", extensions: ["pdf"] },
  { name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] },
  // mkv、avi 不登记：内置视频预览放不出来（实测显示「附件已无法预览」），登记了用户打开后看不了。
  { name: "Video", extensions: ["mp4", "m4v", "mov", "webm"] },
  { name: "Text", extensions: ["txt", "md", "json", "csv", "log"] },
  { name: "Office", extensions: ["docx", "xlsx", "xls", "xlsm", "pptx"] },
  // 右侧面板按文本预览的网页、配置和数据文件；代码文件（js、ts、py 等）按产品决定不登记。
  { name: "Data", extensions: ["html", "xml", "yaml", "yml", "toml", "ini", "conf", "sql"] },
];

const EXTENSIONS = new Set(ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) => group.extensions));

/** electron-builder 的 fileAssociations：只登记为备选打开程序，不抢系统默认。 */
export function buildAttachmentFileAssociations(productName) {
  return ATTACHMENT_FILE_ASSOCIATION_GROUPS.map((group) => ({
    ext: group.extensions,
    name: `${productName} ${group.name}`,
    role: "Viewer",
    rank: "Alternate",
  }));
}

export function hasAttachmentFileAssociationExtension(path) {
  const match = /\.([^./\\]+)$/u.exec(path);
  return Boolean(match && EXTENSIONS.has(match[1].toLowerCase()));
}
