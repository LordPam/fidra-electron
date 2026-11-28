import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useLocalSyncStore } from '@/stores/local-sync-store';
import type { SyncLocationInfo } from '../../shared/sync-location-types';
export function SyncLocationRecovery({ folder }: { folder: string | null }) {
  const [info, setInfo] = useState<SyncLocationInfo | null>(null);
  const [candidate, setCandidate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (folder)
      window.api
        .localSyncInspectLocation(folder)
        .then((result) => {
          if (result.success) setInfo(result.value);
        })
        .catch(() => {});
  }, [folder]);
  const locate = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await window.api.localSyncFindFolder();
      if (!result.success) setError(result.error);
      else {
        setInfo(result.value);
        setCandidate(result.value.path ?? '');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const browse = async () => {
    try {
      const result = await window.api.showOpenDialog({
        title: 'Choose this computer’s mailbox folder',
        properties: ['openDirectory'],
      });
      if (!result.canceled && result.filePaths[0]) {
        setCandidate(result.filePaths[0]);
        const inspected = await window.api.localSyncInspectLocation(
          result.filePaths[0],
        );
        if (inspected.success) setInfo(inspected.value);
      }
    } catch (e) {
      setError(String(e));
    }
  };
  const reconnect = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await window.api.localSyncReconnect({
        syncFolder: candidate,
      });
      if (!result.success) setError(result.error ?? 'Could not reconnect.');
      else {
        await useLocalSyncStore.getState().loadConfig();
        await useLocalSyncStore.getState().loadStatus();
        setCandidate('');
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 text-xs">
      <p className="font-medium">Mailbox location on this computer</p>
      {info && (
        <p className="text-muted-foreground">
          {info.providerName ? `${info.providerName}: ` : ''}
          {info.detail}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void locate()}
        >
          Find saved mailbox
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void browse()}
        >
          Choose mailbox location
        </Button>
      </div>
      {candidate && (
        <div className="space-y-2">
          <p className="break-all">{candidate}</p>
          <Button size="sm" disabled={busy} onClick={() => void reconnect()}>
            Reconnect this computer
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
