import { ArrowRightLeft } from 'lucide-react';

export function TransferParty({ account }: { account: string | null }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 text-muted-foreground">
      <ArrowRightLeft aria-hidden className="h-3.5 w-3.5 shrink-0 text-fidra-teal" />
      <span className="truncate" title={account ?? undefined}>{account ?? 'Account unavailable'}</span>
    </span>
  );
}
