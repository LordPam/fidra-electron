import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import type { CutoverStatus } from '../../shared/sync-cutover-types';
import type { RecoveryResult } from '../../shared/sync-recovery-types';
const labels: Record<string, string> = {
  'awaiting-report': 'Waiting for a fresh peer check',
  'awaiting-rejoin': 'Retained account has not rejoined',
  'upgrade-required': 'Update required',
  'review-required': 'Review required',
  'missing-attachments': 'Files missing',
  'different-state': 'Ledger differs',
  matched: 'Matching ledger and files',
};
export function SyncCutoverPanel({ isAdmin }: { isAdmin: boolean }) {
  const [status, setStatus] = useState<CutoverStatus | null>(null);
  const [replacement, setReplacement] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [destination, setDestination] = useState('');
  const [retired, setRetired] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const run = async (
    action: () => Promise<RecoveryResult<CutoverStatus | null>>,
  ) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (result.success) {
        setStatus(result.value);
        setRetired(
          result.value?.peers
            .filter((peer) => peer.retired)
            .map((peer) => peer.deviceId) ?? [],
        );
      } else setError(result.error);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void run(() => window.api.cutoverStatus());
    window.api
      .replacementAccount()
      .then((result) => {
        if (result.success) setReplacement(result.value);
      })
      .catch((e) => setError(String(e)));
  }, []);
  const choose = async (link = false) => {
    try {
      const selected = await window.api.showOpenDialog({
        title: link
          ? 'Choose the retained original account'
          : 'Choose the shared mailbox on this computer',
        properties: link ? ['openFile'] : ['openDirectory'],
        filters: link
          ? [{ name: 'Fidra account', extensions: ['fdra'] }]
          : undefined,
      });
      if (!selected.canceled && selected.filePaths[0]) {
        if (link)
          void run(() => window.api.linkPredecessor(selected.filePaths[0]));
        else setDestination(selected.filePaths[0]);
      }
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <details className="rounded border p-3 space-y-3">
      <summary className="text-sm font-medium cursor-pointer">
        Mailbox moves and device checks
      </summary>
      <p className="text-xs text-muted-foreground">
        Keep old accounts and mailbox folders until each device has rejoined.
        Updated clients pause at an authorised move; older versions must be
        stopped before publishing.
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {busy && (
        <p role="status" className="text-xs">
          Verifying preserved history…
        </p>
      )}
      {replacement && (
        <Button
          variant="outline"
          disabled={busy}
          onClick={async () => {
            const result = await window.api.switchToFile(replacement);
            if (!result.success)
              setError(result.error ?? 'Could not open the prepared account.');
          }}
        >
          Open recovered or joined account
        </Button>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void choose()}
        >
          Choose mailbox
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !destination}
          onClick={() =>
            void run(() => window.api.relocationFollow(destination))
          }
        >
          Follow signed move
        </Button>
        {isAdmin && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !destination}
            onClick={() =>
              void run(() =>
                window.api.relocationPrepare({
                  destinationFolder: destination,
                }),
              )
            }
          >
            Prepare move to empty mailbox
          </Button>
        )}
      </div>
      {destination && <p className="text-xs break-all">{destination}</p>}
      {status && (
        <div className="space-y-3">
          <p className="text-sm">
            {status.kind === 'recovery' ? 'Recovered team' : 'Mailbox move'} ·{' '}
            {status.phase}
          </p>
          <p className="text-xs break-all">{status.destinationFolder}</p>
          <div className="overflow-auto">
            <table className="w-full text-xs">
              <thead>
                <tr>
                  <th className="text-left p-1">Device</th>
                  <th className="text-left p-1">Latest observation</th>
                  {isAdmin && <th className="text-left p-1">Retire</th>}
                </tr>
              </thead>
              <tbody>
                {status.peers.map((peer) => (
                  <tr key={peer.deviceId} className="border-t">
                    <td className="p-1">
                      {peer.name}
                      <div className="text-muted-foreground break-all">
                        {peer.deviceId}
                      </div>
                    </td>
                    <td className="p-1">
                      {labels[peer.status]}
                      {peer.reportedAt && (
                        <div className="text-muted-foreground">
                          {new Date(peer.reportedAt).toLocaleString()}
                        </div>
                      )}
                    </td>
                    {isAdmin && (
                      <td className="p-1">
                        <input
                          aria-label={`Retire ${peer.deviceId}`}
                          type="checkbox"
                          disabled={busy || status.phase === 'complete'}
                          checked={retired.includes(peer.deviceId)}
                          onChange={(event) =>
                            setRetired((old) =>
                              event.target.checked
                                ? [...old, peer.deviceId]
                                : old.filter((id) => id !== peer.deviceId),
                            )
                          }
                        />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {isAdmin && status.phase !== 'complete' && (
            <>
              <p className="text-xs text-muted-foreground">
                Retiring a device accepts that its unsupplied local edits may be
                missing. Keep its account for a later reviewed contribution.
              </p>
              <label className="flex gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={paused}
                  disabled={busy}
                  onChange={(e) => setPaused(e.target.checked)}
                />
                All old clients are stopped; remaining devices will use the
                updated app and mailbox.
              </label>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  window.api.cutoverStatus(
                    status.kind === 'relocation' ? status.id : undefined,
                  ),
                )
              }
            >
              Refresh device checks
            </Button>
            {isAdmin &&
              status.kind === 'relocation' &&
              status.phase !== 'complete' && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run(() => window.api.relocationRefresh(status.id))
                  }
                >
                  Refresh preserved history
                </Button>
              )}
            {isAdmin && ['prepared', 'publishing'].includes(status.phase) && (
              <Button
                size="sm"
                disabled={busy || !paused}
                onClick={() =>
                  void run(() =>
                    window.api.relocationPublish({
                      id: status.id,
                      reviewDigest: status.reviewDigest,
                      retiredDevices: retired,
                      confirmOldClientsPaused: paused,
                    }),
                  )
                }
              >
                {status.phase === 'publishing'
                  ? 'Resume prepared move'
                  : 'Publish reviewed mailbox move'}
              </Button>
            )}
            {isAdmin && ['published', 'complete'].includes(status.phase) && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(() => window.api.cutoverCheck(status.id))
                }
              >
                Request fresh peer checks
              </Button>
            )}
            {isAdmin && status.phase === 'published' && (
              <Button
                size="sm"
                disabled={
                  busy ||
                  !status.canAuthorize ||
                  !paused ||
                  !status.peers.every(
                    (peer) =>
                      retired.includes(peer.deviceId) ||
                      peer.status === 'matched',
                  )
                }
                onClick={() =>
                  void run(() =>
                    window.api.cutoverComplete({
                      id: status.id,
                      retiredDevices: retired,
                      confirmOldClientsStopped: paused,
                    }),
                  )
                }
              >
                Record reviewed device acceptance
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{status.detail}</p>
          {status.completedAt && (
            <p className="text-xs">
              Acceptance recorded{' '}
              {new Date(status.completedAt).toLocaleString()}. This is a
              historical checkpoint, not proof of future delivery.
            </p>
          )}
        </div>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onClick={() => void choose(true)}
      >
        Link retained original account for peer checks
      </Button>
    </details>
  );
}
