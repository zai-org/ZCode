export interface AttachmentFileAssociationGroup {
  name: string;
  extensions: string[];
}

export const ATTACHMENT_FILE_ASSOCIATION_GROUPS: readonly AttachmentFileAssociationGroup[];
export function buildAttachmentFileAssociations(productName: string): Array<{
  ext: string[];
  name: string;
  role: "Viewer";
  rank: "Alternate";
}>;
export function hasAttachmentFileAssociationExtension(path: string): boolean;
