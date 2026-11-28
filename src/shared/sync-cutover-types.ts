export interface CutoverPeer {
  deviceId: string;
  name: string;
  retired: boolean;
  status:
    | 'awaiting-report'
    | 'awaiting-rejoin'
    | 'upgrade-required'
    | 'review-required'
    | 'missing-attachments'
    | 'different-state'
    | 'matched';
  reportedAt: string | null;
  reportHash: string | null;
}
export interface CutoverStatus {
  id: string;
  kind: 'relocation' | 'recovery';
  phase: 'prepared' | 'publishing' | 'published' | 'complete';
  sourceFolder: string;
  destinationFolder: string;
  files: number;
  reviewDigest: string;
  ledgerDigest: string;
  peers: CutoverPeer[];
  canComplete: boolean;
  canAuthorize: boolean;
  completedAt: string | null;
  detail: string;
}
export interface RelocationPrepareInput {
  destinationFolder: string;
}
export interface RelocationPublishInput {
  id: string;
  reviewDigest: string;
  retiredDevices: string[];
  confirmOldClientsPaused: boolean;
}
