export interface SyncLocationInfo {
  path: string | null;
  provider: 'registered' | 'unknown' | 'unregistered';
  providerName?: string;
  detail: string;
  savedReference: boolean;
}
