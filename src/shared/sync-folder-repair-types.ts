export interface FolderRepairPreview {
  id: string;
  phase: 'review' | 'copying' | 'complete';
  sourceFolder: string;
  destinationFolder: string;
  groupId: string;
  deviceId: string;
  upgradeIdentity: boolean;
  filesToCopy: number;
  filesAlreadyPresent: number;
  changesRetained: number;
  missingAttachments: string[];
  warnings: string[];
  reviewDigest: string;
}

export interface FolderRepairApply {
  id: string;
  reviewDigest: string;
  confirmSharedFolder: boolean;
}
