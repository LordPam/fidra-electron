import type Database from 'better-sqlite3';
import {
  predecessorForJoin,
  readRecoveryCertificate,
} from './recovery-cutover';
import { rejoinFingerprint, sourceFingerprint } from './recovery-state';
export interface RejoinPlan {
  deviceId: string;
  fingerprint: string;
  kind: string;
  oldPath: string;
  newPath: string;
}
/** Keeps a retained predecessor paused across interrupted native invitation joins. */
export function preparePredecessorJoin(
  db: Database.Database,
  oldPath: string,
  folder: string,
  newPath: string,
  secret: string,
): RejoinPlan | undefined {
  const prior = predecessorForJoin(db, folder, secret);
  if (!prior) return undefined;
  const certificate = readRecoveryCertificate(folder, secret)!;
  const plan = {
    ...prior,
    kind: certificate.fingerprintKind ?? 'full-v1',
    oldPath,
    newPath,
  };
  const pending = db
    .prepare("SELECT value FROM sync_meta WHERE key='recovery.rejoinPending'")
    .pluck()
    .get() as string | undefined;
  if (pending && JSON.parse(pending).newPath !== newPath)
    throw new Error(
      'An earlier account join is pending. Open its prepared account or resume with the same destination.',
    );
  db.prepare(
    "INSERT INTO sync_meta(key,value) VALUES ('recovery.rejoinPending',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
  ).run(JSON.stringify(plan));
  return plan;
}
export function attachPredecessorJoin(
  old: Database.Database,
  next: Database.Database,
  plan: RejoinPlan,
): void {
  const current =
    plan.kind === 'ledger-rejoin-v1'
      ? rejoinFingerprint(old)
      : sourceFingerprint(old);
  if (current !== plan.fingerprint)
    throw new Error(
      'The retained original changed during joining. Preserve it for late-contribution review.',
    );
  next
    .prepare(
      "INSERT INTO sync_meta(key,value) VALUES ('cutover.predecessor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run(
      JSON.stringify({
        deviceId: plan.deviceId,
        fingerprint: plan.fingerprint,
      }),
    );
  for (const [key, value] of [
    ['cutover.predecessorPath', plan.oldPath],
    ['cutover.predecessorKind', plan.kind],
  ])
    next
      .prepare(
        'INSERT INTO sync_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      )
      .run(key, value);
}
export function finishPredecessorJoin(
  db: Database.Database,
  plan: RejoinPlan,
  success: boolean,
): void {
  db.transaction(() => {
    if (success)
      db.prepare(
        "INSERT INTO sync_meta(key,value) VALUES ('recovery.rejoined',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(JSON.stringify({ newDbPath: plan.newPath }));
    db.prepare(
      "DELETE FROM sync_meta WHERE key='recovery.rejoinPending'",
    ).run();
  }).immediate();
}
