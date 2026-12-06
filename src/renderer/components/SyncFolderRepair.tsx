import { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { useLocalSyncStore } from '@/stores/local-sync-store';
import type { FolderRepairPreview } from '../../shared/sync-folder-repair-types';

export function SyncFolderRepair({ folder }: { folder: string | null }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<FolderRepairPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const show = async () => {
    setOpen(true); setBusy(true); setError(''); setConfirmed(false);
    try {
      const result = await window.api.folderRepairLatest();
      if (!result.success) setError(result.error);
      else { setPreview(result.value); setSelected(result.value?.destinationFolder ?? ''); }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const choose = async () => {
    try {
      const result = await window.api.showOpenDialog({ title: 'Choose the shared OneDrive team folder', properties: ['openDirectory'] });
      if (!result.canceled && result.filePaths[0]) { setSelected(result.filePaths[0]); setPreview(null); setConfirmed(false); setError(''); }
    } catch (e) { setError(String(e)); }
  };
  const inspect = async () => {
    setBusy(true); setError(''); setConfirmed(false);
    try {
      const result = await window.api.folderRepairPrepare(selected);
      if (result.success) setPreview(result.value); else setError(result.error);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    if (!preview) return;
    setBusy(true); setError('');
    try {
      const result = await window.api.folderRepairApply({ id: preview.id, reviewDigest: preview.reviewDigest, confirmSharedFolder: confirmed });
      if (!result.success) setError(result.error);
      else {
        setPreview(result.value);
        await useLocalSyncStore.getState().loadConfig();
        await useLocalSyncStore.getState().loadStatus();
      }
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const close = () => {
    if (busy) return;
    setOpen(false);
    void window.api.folderRepairClose().catch(() => { /* The saved repair remains available after closing this view. */ });
  };
  return <>
    <Button variant="outline" size="sm" onClick={() => void show()}>Repair sync folder</Button>
    <Dialog open={open} onOpenChange={(value) => { if (!value) close(); }}>
      <DialogContent className="max-w-xl max-h-[85vh] overflow-y-auto" onInteractOutside={(event) => { if (busy) event.preventDefault(); }}>
        <DialogHeader><DialogTitle>Repair sync folder</DialogTitle><DialogDescription>
          Reconnect this account to the shared team folder and copy changes sent to the old location. Your account, users and both devices stay in place.
        </DialogDescription></DialogHeader>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {busy && <p role="status" className="text-sm">Preserving and checking sync files… This can take a few minutes.</p>}
        <div className="text-sm space-y-2">
          <p className="font-medium">Saved folder</p><p className="text-xs break-all">{folder ?? 'No folder configured'}</p>
          <Button variant="outline" disabled={busy || preview?.phase === 'copying'} onClick={() => void choose()}>Choose shared folder</Button>
          {selected && <><p className="font-medium">Selected shared folder</p><p className="text-xs break-all">{selected}</p></>}
          <p className="text-xs text-muted-foreground">Update Fidra on both computers first. Choose the folder inside OneDrive that your team already shares. Its full path can differ on each computer.</p>
        </div>
        {!preview && <Button disabled={busy || !selected} onClick={() => void inspect()}>Check folder and missing exports</Button>}
        {preview && <div className="space-y-3 text-sm">
          {preview.phase === 'complete' ? <>
            <p role="status" className="font-medium">Folder repaired. This account is connected to the selected team folder.</p>
            <p>Your partner keeps their account. Update their app, then use Local Sync → Configure → Choose mailbox location → Reconnect this computer to select this same shared folder.</p>
            <p className="text-xs text-muted-foreground">Use Delivery evidence to check receipt. Any financial conflicts remain in the usual review queue.</p>
          </> : <>
            <p className="font-medium">Existing team verified</p>
            <ul className="list-disc pl-5 space-y-1"><li>{preview.filesToCopy} files to copy; {preview.filesAlreadyPresent} already present.</li>
              <li>{preview.changesRetained} transactions retained in your account.</li>
              <li>{preview.upgradeIdentity ? 'The existing team folder’s identity will be upgraded.' : 'The existing team folder identity is retained.'}</li></ul>
            <p>A private backup has been preserved. Existing files are retained. Financial disagreements go through the usual conflict review.</p>
            <label className="flex gap-2 items-start"><input type="checkbox" disabled={busy} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />This is the same shared OneDrive folder used by my team.</label>
            <Button disabled={busy || !confirmed} onClick={() => void apply()}>{preview.phase === 'copying' ? 'Resume copying and reconnect' : 'Copy missing exports and reconnect'}</Button>
            <Button variant="outline" disabled={busy} onClick={() => void inspect()}>Refresh folder review</Button>
          </>}
          {preview.warnings.map((warning) => <p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}
          {preview.missingAttachments.length > 0 && <details><summary className="cursor-pointer">Receipt files to recover later ({preview.missingAttachments.length})</summary><ul className="list-disc pl-5 text-xs">{preview.missingAttachments.map((name) => <li key={name}>{name}</li>)}</ul></details>}
        </div>}
        <Button variant="outline" disabled={busy} onClick={close}>Close</Button>
      </DialogContent>
    </Dialog>
  </>;
}
