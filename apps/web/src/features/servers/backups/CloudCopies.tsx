import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CloudDownload, CloudUpload, Loader2, RefreshCw, Settings2 } from 'lucide-react';
import type { ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import {
  CLOUD_TARGETS,
  type BackupCloudCopy,
  type BackupEntry,
  type CloudOnlyBackup,
  type CloudTarget,
} from '@mornihosting/shared';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Pill, type PillTone } from '@/components/ui/pill';
import { CLOUD_TILES, cloudQuery } from '@/features/admin/cloud';
import { useSession } from '@/features/auth/session';
import { api } from '@/lib/api';
import { formatBytes, formatDateTime, formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';

const POLL_MS = 1500;

const COPY_TONES: Readonly<Record<BackupCloudCopy['status'], PillTone>> = {
  queued: 'neutral',
  uploading: 'accent',
  done: 'ok',
  failed: 'bad',
};

/** OneDrive first, like in the admin area. */
const byCloud = <T extends { readonly target: CloudTarget }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => CLOUD_TARGETS.indexOf(a.target) - CLOUD_TARGETS.indexOf(b.target));

const KIND_TONE: Readonly<Record<BackupEntry['kind'], PillTone>> = {
  manual: 'neutral',
  scheduled: 'accent',
  'before-restore': 'warn',
};

/** A small square in the cloud's own colour. */
function CloudDot({ target }: { target: CloudTarget }): ReactElement {
  return <span aria-hidden className={cn('size-2.5 shrink-0 rounded-[3px]', CLOUD_TILES[target])} />;
}

/** Where one backup stands in each cloud: done, uploading with percent, waiting or failed (with "try again"). */
export function CloudChips({
  serverId,
  copies,
}: {
  serverId: string;
  copies: readonly BackupCloudCopy[];
}): ReactElement | null {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: (uploadId: number) => api(`/api/cloud/uploads/${uploadId}/retry`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['backups', serverId] }),
  });
  if (!copies.length) return null;
  const text = (copy: BackupCloudCopy): string => {
    const cloud = t(`cloud.names.${copy.target}`);
    const texts: Readonly<Record<BackupCloudCopy['status'], () => string>> = {
      queued: () => t('backups.cloud.queued', { cloud }),
      uploading: () => t('backups.cloud.uploading', { cloud, percent: copy.progress ?? 0 }),
      done: () => t('backups.cloud.done', { cloud }),
      failed: () => t('backups.cloud.failed', { cloud }),
    };
    return texts[copy.status]();
  };
  const hint = (copy: BackupCloudCopy): string | undefined => {
    if (copy.status === 'failed') return copy.error ?? undefined;
    if (copy.uploadedAt) return t('backups.cloud.uploadedAt', { when: formatDateTime(copy.uploadedAt) });
    return undefined;
  };
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {byCloud(copies).map((copy) => (
        <span key={copy.uploadId} className="inline-flex items-center gap-1">
          <Pill tone={COPY_TONES[copy.status]} dot={false} className="gap-1.5" title={hint(copy)}>
            {copy.status === 'uploading' ? (
              <Loader2 className="size-3 animate-spin" aria-hidden />
            ) : (
              <CloudDot target={copy.target} />
            )}
            {text(copy)}
          </Pill>
          {copy.status === 'failed' ? (
            <Button
              size="icon-sm"
              variant="ghost"
              className="size-7"
              aria-label={t('backups.cloud.retry', { cloud: t(`cloud.names.${copy.target}`) })}
              title={t('backups.cloud.retry', { cloud: t(`cloud.names.${copy.target}`) })}
              disabled={retry.isPending}
              onClick={() => retry.mutate(copy.uploadId)}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          ) : null}
        </span>
      ))}
    </div>
  );
}

interface CloudOnlyGroup {
  readonly fileName: string;
  readonly copies: readonly CloudOnlyBackup[];
}

const groupByFile = (list: readonly CloudOnlyBackup[]): readonly CloudOnlyGroup[] =>
  list.reduce<CloudOnlyGroup[]>((groups, entry) => {
    const group = groups.find((g) => g.fileName === entry.fileName);
    if (group) return groups.map((g) => (g === group ? { ...g, copies: byCloud([...g.copies, entry]) } : g));
    return [...groups, { fileName: entry.fileName, copies: [entry] }];
  }, []);

/** Backups that were cleaned up here but still lie in a cloud; one click copies them back. */
export function CloudOnlyCard({ serverId }: { serverId: string }): ReactElement | null {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const key = ['backups-cloud', serverId];
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => api<{ backups: CloudOnlyBackup[] }>(`/api/servers/${serverId}/backups/cloud`),
    refetchInterval: (query) => (query.state.data?.backups.some((b) => b.fetching) ? POLL_MS : false),
  });
  const fetchBack = useMutation({
    mutationFn: (entry: CloudOnlyBackup) =>
      api(`/api/servers/${serverId}/backups/cloud/${entry.uploadId}/fetch`, { method: 'POST' }),
    onSuccess: async (_r, entry) => {
      toast.success(t('backups.cloud.fetching', { cloud: t(`cloud.names.${entry.target}`) }));
      await queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const groups = groupByFile(data?.backups ?? []);
  if (!groups.length) return null;
  return (
    <Card className="p-5">
      <CardHeader className="mb-1">
        <CardTitle className="flex items-center gap-2">
          <CloudDownload className="size-4 text-primary" aria-hidden />
          {t('backups.cloud.onlyTitle')}
        </CardTitle>
      </CardHeader>
      <CardDescription className="mb-3">{t('backups.cloud.onlyText')}</CardDescription>
      <div className="divide-y divide-border">
        {groups.map((group) => {
          const first = group.copies[0];
          if (!first) return null;
          const busy = group.copies.some((c) => c.fetching);
          const failed = group.copies.find((c) => c.fetchError);
          return (
            <div key={group.fileName} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1 basis-48">
                <div className="flex flex-wrap items-center gap-2">
                  <b className="text-sm font-semibold">{formatDateTime(first.createdAt)}</b>
                  <Pill tone={KIND_TONE[first.kind]} dot={false}>
                    {t(`backups.kind.${first.kind}`)}
                  </Pill>
                </div>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
                  <span>
                    {formatBytes(first.sizeBytes)} · {formatRelative(first.createdAt)}
                  </span>
                  {group.copies.map((c) => (
                    <span key={c.uploadId} className="inline-flex items-center gap-1">
                      <CloudDot target={c.target} />
                      {t(`cloud.names.${c.target}`)}
                    </span>
                  ))}
                </p>
                {failed?.fetchError ? (
                  <p role="alert" className="mt-1 text-[12px] text-destructive">
                    {t('backups.cloud.fetchFailed', { reason: failed.fetchError })}
                  </p>
                ) : null}
              </div>
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                {busy ? (
                  <Pill tone="accent" dot={false} className="gap-1.5">
                    <Loader2 className="size-3 animate-spin" aria-hidden />
                    {t('backups.cloud.fetchingShort')}
                  </Pill>
                ) : (
                  group.copies.map((c) => (
                    <Button
                      key={c.uploadId}
                      size="sm"
                      variant="secondary"
                      disabled={fetchBack.isPending}
                      onClick={() => fetchBack.mutate(c)}
                    >
                      <CloudDownload />
                      {group.copies.length > 1
                        ? t('backups.cloud.fetchFrom', { cloud: t(`cloud.names.${c.target}`) })
                        : t('backups.cloud.fetch')}
                    </Button>
                  ))
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/** For admins: whether new backups also go to OneDrive or iCloud, with the way to the settings. */
export function CloudHintCard(): ReactElement | null {
  const { t } = useTranslation();
  const { me } = useSession();
  const isAdmin = me.user.isAdmin;
  const { data } = useQuery({ ...cloudQuery, retry: false, enabled: isAdmin });
  if (!isAdmin || !data?.available) return null;
  const on = data.targets.filter((target) => target.connected && target.enabled);
  return (
    <Card className="p-5">
      <CardHeader className="mb-1">
        <CardTitle className="flex items-center gap-2">
          <CloudUpload className="size-4 text-primary" aria-hidden />
          {t('backups.cloud.hintTitle')}
        </CardTitle>
      </CardHeader>
      <CardDescription className="mb-3">
        {on.length
          ? t('backups.cloud.hintOn', {
              clouds: on.map((target) => t(`cloud.names.${target.target}`)).join(' + '),
            })
          : t('backups.cloud.hintOff')}
      </CardDescription>
      <Button size="sm" variant={on.length ? 'secondary' : 'default'} asChild>
        <Link to="/settings#cloud">
          <Settings2 />
          {on.length ? t('backups.cloud.hintSettings') : t('backups.cloud.hintSetup')}
        </Link>
      </Button>
    </Card>
  );
}
