import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  Cloud,
  ExternalLink,
  Gauge,
  Link2,
  LogIn,
  MessageSquareText,
  RefreshCw,
  Save,
  Smartphone,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import { useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import {
  CLOUD_BWLIMIT_MAX,
  CLOUD_FOLDER,
  CLOUD_KEEP_MAX,
  type CloudQuestion,
  type CloudStatus,
  type CloudTargetStatus,
} from '@mornihosting/shared';
import { Button } from '@/components/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/misc';
import { Pill, type PillTone } from '@/components/ui/pill';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { formatBytes, formatDate, formatRelative } from '@/lib/format';
import { errorText } from '@/lib/query';
import { cn } from '@/lib/utils';
import { CLOUD_TILES, cloudQuery } from './cloud';

const MS_PER_DAY = 86_400_000;
/** From this many days before the end, the iCloud sign-in is shown in amber. */
const SOON_DAYS = 7;
const PERCENT = 100;
/** The address the browser lands on after the Microsoft sign-in starts like this. */
const LANDING_START = 'http://localhost:53682/';
const CODE_LENGTH = 6;

type Look = 'off' | 'problem' | 'paused' | 'ok';
const LOOK_TONES: Readonly<Record<Look, PillTone>> = {
  off: 'neutral',
  problem: 'bad',
  paused: 'warn',
  ok: 'ok',
};
const lookOf = (status: CloudTargetStatus): Look => {
  const flags: Readonly<Record<Exclude<Look, 'ok'>, boolean>> = {
    off: !status.connected,
    problem: status.problem !== null,
    paused: !status.enabled,
  };
  return (['off', 'problem', 'paused'] as const).find((look) => flags[look]) ?? 'ok';
};

const daysLeft = (iso: string | null): number | null =>
  iso ? Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / MS_PER_DAY)) : null;

function useCloudAction<TBody>(path: string, method: 'POST' | 'PUT' | 'DELETE' = 'POST') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body?: TBody) => api<unknown>(path, { method, ...(body === undefined ? {} : { body }) }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: cloudQuery.queryKey }),
  });
}

function ErrorLine({ error }: { error: unknown }): ReactElement | null {
  if (!error) return null;
  return (
    <p role="alert" className="rounded-[10px] bg-destructive-soft px-3 py-2 text-sm">
      {errorText(error)}
    </p>
  );
}

/** Account, last upload, what lies in the cloud and how full it is. */
function Facts({ status }: { status: CloudTargetStatus }): ReactElement {
  const { t } = useTranslation();
  const space = status.space;
  const used = space?.usedBytes ?? null;
  const total = space?.totalBytes ?? null;
  const share = used !== null && total ? Math.min(PERCENT, Math.round((used / total) * PERCENT)) : null;
  const rows: readonly (readonly [string, ReactNode])[] = [
    [t('cloud.account'), status.account ?? '–'],
    [t('cloud.lastUpload'), status.lastUploadAt ? formatRelative(status.lastUploadAt) : t('cloud.never')],
    [
      t('cloud.stored'),
      t('cloud.storedValue', { count: status.stored, size: formatBytes(status.storedBytes) }),
    ],
    [
      t('cloud.waiting'),
      status.waiting ? t('cloud.waitingValue', { count: status.waiting }) : t('cloud.nothingWaits'),
    ],
  ];
  return (
    <div className="grid gap-3">
      <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 truncate font-semibold">{value}</dd>
          </div>
        ))}
      </dl>
      {share !== null && total ? (
        <div className="grid gap-1">
          <div className="h-2 overflow-hidden rounded-full bg-secondary">
            <div className="h-full rounded-full bg-primary" style={{ width: `${share}%` }} />
          </div>
          <p className="text-[12px] text-muted-foreground">
            {t('cloud.space', {
              used: formatBytes(used ?? 0),
              total: formatBytes(total),
              free: formatBytes(space?.freeBytes ?? 0),
            })}
          </p>
        </div>
      ) : null}
    </div>
  );
}

function ProblemBox({ status }: { status: CloudTargetStatus }): ReactElement | null {
  const { t } = useTranslation();
  if (!status.problem) return null;
  return (
    <div
      role="alert"
      className="grid gap-1 rounded-[12px] border border-destructive/40 bg-destructive-soft p-3 text-sm"
    >
      <p className="flex items-start gap-2 font-semibold">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        {t(`cloud.problem.${status.problem}`, { cloud: t(`cloud.names.${status.target}`) })}
      </p>
      {status.problemDetail ? (
        <p className="break-words text-[13px] text-muted-foreground">
          {t('cloud.cloudSays', { cloud: t(`cloud.names.${status.target}`) })} {status.problemDetail}
        </p>
      ) : null}
    </div>
  );
}

/** Pause/go on, sign in again and sign out (with a second click to be sure). */
function Controls({ status, onRelogin }: { status: CloudTargetStatus; onRelogin: () => void }): ReactElement {
  const { t } = useTranslation();
  const [sure, setSure] = useState(false);
  const toggle = useCloudAction<{ enabled: boolean }>(`/api/cloud/${status.target}`, 'PUT');
  const remove = useCloudAction(`/api/cloud/${status.target}`, 'DELETE');
  return (
    <div className="grid gap-3">
      <label className="flex items-start gap-3 rounded-[12px] border border-border p-3">
        <Switch
          checked={status.enabled}
          onCheckedChange={(enabled) => toggle.mutate({ enabled })}
          disabled={toggle.isPending}
          className="mt-0.5"
        />
        <span>
          <b className="block text-sm font-semibold">{t('cloud.enabled')}</b>
          <span className="text-[13px] text-muted-foreground">
            {t('cloud.enabledHint', { cloud: t(`cloud.names.${status.target}`) })}
          </span>
        </span>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={onRelogin}>
          <RefreshCw />
          {t('cloud.relogin')}
        </Button>
        <Button
          variant={sure ? 'destructive' : 'ghost'}
          size="sm"
          disabled={remove.isPending}
          onClick={() => (sure ? remove.mutate(undefined) : setSure(true))}
        >
          <Unplug />
          {sure ? t('cloud.disconnectSure') : t('cloud.disconnect')}
        </Button>
        {sure ? (
          <Button variant="ghost" size="sm" onClick={() => setSure(false)}>
            {t('common.cancel')}
          </Button>
        ) : null}
      </div>
      {sure ? <p className="text-[13px] text-muted-foreground">{t('cloud.disconnectHint')}</p> : null}
      <ErrorLine error={toggle.error ?? remove.error} />
    </div>
  );
}

/** The browser's address bar as it looks after the Microsoft sign-in, so it is clear what to copy. */
function AddressBarHint(): ReactElement {
  const { t } = useTranslation();
  return (
    <div className="grid gap-1.5 rounded-[12px] bg-secondary p-3 text-[13px]">
      <div className="flex min-w-0 items-center gap-2 rounded-full border border-border bg-background px-3 py-1.5 font-mono text-[12px]">
        <Link2 className="size-3.5 shrink-0 text-primary" aria-hidden />
        <span className="min-w-0 truncate">
          <mark className="rounded bg-primary/15 px-0.5 text-foreground">
            {LANDING_START}?code=M.C5…&state=…
          </mark>
        </span>
      </div>
      <span className="text-muted-foreground">{t('cloud.onedrive.pageGone')}</span>
    </div>
  );
}

function OnedriveLogin({ onDone }: { status: CloudTargetStatus; onDone: () => void }): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [link, setLink] = useState<string | null>(null);
  const [pasted, setPasted] = useState('');
  const start = useMutation({
    mutationFn: () => api<{ url: string }>('/api/cloud/onedrive/login', { method: 'POST' }),
    onSuccess: (result) => setLink(result.url),
  });
  const finish = useMutation({
    mutationFn: (url: string) =>
      api<CloudStatus>('/api/cloud/onedrive/finish', { method: 'POST', body: { url } }),
    onSuccess: (status) => {
      queryClient.setQueryData(cloudQuery.queryKey, status);
      toast.success(t('cloud.connected', { cloud: t('cloud.names.onedrive') }));
      onDone();
    },
  });
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (pasted.trim()) finish.mutate(pasted.trim());
  };
  return (
    <ol className="grid gap-4 text-sm">
      <li className="grid gap-2">
        <b className="font-semibold">{t('cloud.onedrive.step1')}</b>
        <div className="flex flex-wrap gap-2">
          <Button
            onClick={() => start.mutate()}
            disabled={start.isPending}
            variant={link ? 'secondary' : 'default'}
          >
            <LogIn />
            {link ? t('cloud.onedrive.again') : t('cloud.onedrive.start')}
          </Button>
          {link ? (
            <Button asChild>
              <a href={link} target="_blank" rel="noreferrer">
                <ExternalLink />
                {t('cloud.onedrive.open')}
              </a>
            </Button>
          ) : null}
        </div>
        <ErrorLine error={start.error} />
      </li>
      {link ? (
        <li className="grid gap-2">
          <b className="font-semibold">{t('cloud.onedrive.step2')}</b>
          <AddressBarHint />
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <Field id="onedrive-landing" label={t('cloud.onedrive.paste')} className="min-w-0 flex-1">
              <Input
                id="onedrive-landing"
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder={LANDING_START}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
              />
            </Field>
            <Button type="submit" disabled={finish.isPending || !pasted.trim()}>
              <CheckCircle2 />
              {t('cloud.onedrive.finish')}
            </Button>
          </form>
          <ErrorLine error={finish.error} />
        </li>
      ) : null}
    </ol>
  );
}

/** The code Apple shows on the iPhone (or sends by SMS), or the phone the SMS should go to. */
function AppleQuestion({
  question,
  onAnswer,
  pending,
}: {
  question: CloudQuestion;
  onAnswer: (answer: string) => void;
  pending: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const [code, setCode] = useState('');
  if (question.kind === 'phone') {
    return (
      <div className="grid gap-2">
        <b className="text-sm font-semibold">{t('cloud.icloud.pickPhone')}</b>
        <div className="flex flex-wrap gap-2">
          {question.phones.map((phone) => (
            <Button
              key={phone.value}
              variant="secondary"
              disabled={pending}
              onClick={() => onAnswer(phone.value)}
            >
              <Smartphone />
              {phone.label}
            </Button>
          ))}
        </div>
      </div>
    );
  }
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (code.trim()) onAnswer(code.trim());
  };
  return (
    <form onSubmit={submit} className="grid gap-2">
      <p className="text-sm">
        {question.sentTo ? t('cloud.icloud.smsSent', { to: question.sentTo }) : t('cloud.icloud.codeOnPhone')}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Field id="icloud-code" label={t('cloud.icloud.code')} className="w-40">
          <Input
            id="icloud-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={CODE_LENGTH}
            className="text-center font-mono text-lg tracking-[0.3em]"
            autoFocus
          />
        </Field>
        <Button type="submit" disabled={pending || !code.trim()}>
          <CheckCircle2 />
          {t('cloud.icloud.confirm')}
        </Button>
        {question.canSms ? (
          <Button type="button" variant="ghost" disabled={pending} onClick={() => onAnswer('sms')}>
            <MessageSquareText />
            {t('cloud.icloud.sms')}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function IcloudLogin({ status, onDone }: { status: CloudTargetStatus; onDone: () => void }): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [appleId, setAppleId] = useState(status.account ?? '');
  const [password, setPassword] = useState('');
  const [question, setQuestion] = useState<CloudQuestion | null>(null);
  const settle = async (next: CloudQuestion | null): Promise<void> => {
    setQuestion(next);
    if (next) return;
    await queryClient.invalidateQueries({ queryKey: cloudQuery.queryKey });
    toast.success(t('cloud.connected', { cloud: t('cloud.names.icloud') }));
    onDone();
  };
  const start = useMutation({
    mutationFn: () =>
      api<{ question: CloudQuestion | null }>('/api/cloud/icloud/login', {
        method: 'POST',
        body: { appleId: appleId.trim(), ...(password ? { password } : {}) },
      }),
    onSuccess: (result) => settle(result.question),
  });
  const answer = useMutation({
    mutationFn: (value: string) =>
      api<{ question: CloudQuestion | null }>('/api/cloud/icloud/answer', {
        method: 'POST',
        body: { answer: value },
      }),
    onSuccess: (result) => settle(result.question),
  });
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    start.mutate();
  };
  const reuse = status.connected;
  return (
    <div className="grid gap-4 text-sm">
      {question ? (
        <AppleQuestion
          question={question}
          pending={answer.isPending}
          onAnswer={(value) => answer.mutate(value)}
        />
      ) : (
        <form onSubmit={submit} className="grid gap-3">
          <p className="rounded-[12px] bg-secondary p-3 text-[13px] text-muted-foreground">
            {t('cloud.icloud.before')}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="icloud-id" label={t('cloud.icloud.appleId')}>
              <Input
                id="icloud-id"
                type="email"
                value={appleId}
                onChange={(e) => setAppleId(e.target.value)}
                autoComplete="username"
                required
              />
            </Field>
            <Field
              id="icloud-password"
              label={t('cloud.icloud.password')}
              hint={reuse ? t('cloud.icloud.passwordKept') : undefined}
            >
              <Input
                id="icloud-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required={!reuse}
              />
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={start.isPending || !appleId.trim()}>
              <LogIn />
              {t('cloud.icloud.start')}
            </Button>
          </div>
          <p className="text-[13px] text-muted-foreground">{t('cloud.icloud.privacy')}</p>
        </form>
      )}
      <ErrorLine error={start.error ?? answer.error} />
    </div>
  );
}

function TargetCard({ status }: { status: CloudTargetStatus }): ReactElement {
  const { t } = useTranslation();
  const [relogin, setRelogin] = useState(false);
  const look = lookOf(status);
  const left = daysLeft(status.expiresAt);
  const showLogin = !status.connected || relogin;
  const Login = { onedrive: OnedriveLogin, icloud: IcloudLogin }[status.target];
  return (
    <Card fold={`cloud-${status.target}`} foldOpen className="grid min-w-0 gap-4 p-5 sm:p-6">
      <CardHeader className="mb-0">
        <CardTitle className="flex flex-wrap items-center gap-3">
          <span
            className={cn(
              'grid size-10 place-items-center rounded-[12px] shadow-sm',
              CLOUD_TILES[status.target],
            )}
          >
            <Cloud className="size-5" aria-hidden />
          </span>
          {t(`cloud.names.${status.target}`)}
          <Pill tone={LOOK_TONES[look]}>{t(`cloud.look.${look}`)}</Pill>
        </CardTitle>
      </CardHeader>
      <CardDescription>{t(`cloud.${status.target}.intro`)}</CardDescription>
      {status.connected && left !== null ? (
        <p
          className={cn(
            'rounded-[12px] px-3 py-2 text-sm',
            left <= SOON_DAYS ? 'bg-warning-soft font-semibold' : 'bg-secondary',
          )}
        >
          {t('cloud.icloud.validUntil', { date: formatDate(status.expiresAt ?? ''), count: left })}
        </p>
      ) : null}
      <ProblemBox status={status} />
      {status.connected ? <Facts status={status} /> : null}
      {showLogin ? (
        <Login status={status} onDone={() => setRelogin(false)} />
      ) : (
        <Controls status={status} onRelogin={() => setRelogin(true)} />
      )}
      {relogin ? (
        <Button variant="ghost" size="sm" className="justify-self-start" onClick={() => setRelogin(false)}>
          {t('common.cancel')}
        </Button>
      ) : null}
    </Card>
  );
}

function LimitsCard({ status }: { status: CloudStatus }): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [keep, setKeep] = useState(String(status.keep));
  const [brake, setBrake] = useState(String(status.bwlimitMbit));
  const save = useMutation({
    mutationFn: () =>
      api<CloudStatus>('/api/cloud/settings', {
        method: 'PUT',
        body: { keep: Number(keep), bwlimitMbit: Number(brake) },
      }),
    onSuccess: (fresh) => {
      queryClient.setQueryData(cloudQuery.queryKey, fresh);
      toast.success(t('common.saved'));
    },
  });
  const keepOk = Number.isInteger(Number(keep)) && Number(keep) >= 1 && Number(keep) <= CLOUD_KEEP_MAX;
  const brakeOk = Number.isInteger(Number(brake)) && Number(brake) >= 0 && Number(brake) <= CLOUD_BWLIMIT_MAX;
  return (
    <Card fold="cloud-limits" className="grid min-w-0 gap-4 p-5 sm:p-6">
      <CardHeader className="mb-0">
        <CardTitle className="flex items-center gap-2">
          <Gauge className="size-5 text-primary" aria-hidden />
          {t('cloud.limits.title')}
        </CardTitle>
      </CardHeader>
      <CardDescription>{t('cloud.limits.text', { folder: CLOUD_FOLDER })}</CardDescription>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="cloud-keep" label={t('cloud.limits.keep')} hint={t('cloud.limits.keepHint')}>
          <Input
            id="cloud-keep"
            type="number"
            inputMode="numeric"
            min={1}
            max={CLOUD_KEEP_MAX}
            value={keep}
            onChange={(e) => setKeep(e.target.value)}
          />
        </Field>
        <Field id="cloud-brake" label={t('cloud.limits.brake')} hint={t('cloud.limits.brakeHint')}>
          <Input
            id="cloud-brake"
            type="number"
            inputMode="numeric"
            min={0}
            max={CLOUD_BWLIMIT_MAX}
            value={brake}
            onChange={(e) => setBrake(e.target.value)}
          />
        </Field>
      </div>
      <div className="flex justify-end">
        <Button disabled={save.isPending || !keepOk || !brakeOk} onClick={() => save.mutate()}>
          <Save />
          {t('common.save')}
        </Button>
      </div>
      <ErrorLine error={save.error} />
    </Card>
  );
}

/** Admin tab "Cloud backups": OneDrive and iCloud, each signed in once; new server backups go up on their own. */
export function CloudBackupSection(): ReactElement {
  const { t } = useTranslation();
  const { data } = useQuery(cloudQuery);
  if (!data) return <Skeleton className="h-64 rounded-[16px]" />;
  if (!data.available) {
    return (
      <Card className="grid gap-2 p-5 sm:p-6">
        <CardTitle>{t('cloud.missingTitle')}</CardTitle>
        <CardDescription>{t('cloud.missingText')}</CardDescription>
      </Card>
    );
  }
  return (
    <>
      {data.targets.map((status) => (
        <TargetCard key={status.target} status={status} />
      ))}
      <LimitsCard key={`${data.keep}-${data.bwlimitMbit}`} status={data} />
    </>
  );
}
