// 直接从 contracts 再导出，不经过 ../deps.js。Bug 根因：deps 会引入工具注册表，而 Read 工具又经
// attachment-video 依赖本文件；经 deps 再导出会形成循环，内置工具表在循环里提前求值时，
// Read 等工具条目会是 undefined。
export { base64PayloadByteLength } from "@zcode/contracts";

export function parseDataUrlHeader(dataUrl: string): { mediaType: string } | undefined {
  const commaIndex = dataUrl.indexOf(",");
  if (dataUrl.slice(0, "data:".length).toLowerCase() !== "data:" || commaIndex < 0) {
    return undefined;
  }
  const mediaType = dataUrl.slice("data:".length, commaIndex).split(";", 1)[0]?.trim();
  return mediaType ? { mediaType: mediaType.toLowerCase() } : undefined;
}

export function isStrictBase64Payload(payload: string): boolean {
  if (payload.length === 0) return true;
  if (payload.length % 4 !== 0) return false;
  const paddingBytes = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const contentLength = payload.length - paddingBytes;
  for (let index = 0; index < contentLength; index += 1) {
    const code = payload.charCodeAt(index);
    const valid =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!valid) return false;
  }
  for (let index = contentLength; index < payload.length; index += 1) {
    if (payload.charCodeAt(index) !== 61) return false;
  }
  return true;
}
