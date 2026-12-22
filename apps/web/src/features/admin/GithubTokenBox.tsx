import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, KeyRound, Save, TriangleAlert } from 'lucide-react';
import { useState, type FormEvent, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { TOKEN_WARN_DAYS, type UpdateInfo } from '@mornihosting/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/components/ui/label';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { errorText } from '@/lib/query';
import { cn } from '@/lib/utils';
import { updateQuery } from '@/features/shell/UpdateCard';

/** GitHub's page for a new fine-grained token. */
const NEW_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
/** The longest lifetime GitHub allows for a fine-grained token, in days. */
const TOKEN_DAYS = 366;
/**
 * The page with everything filled in that GitHub lets a link fill in (docs: "Pre-filling fine-grained personal access
 * token details using URL parameters"): name, owner, one year, Contents read-only. Only the repository is left to pick.
 */
const newTokenUrl = (repo: string): string => {
  const [owner = ''] = repo.split('/');
  const params = new URLSearchParams({
    name: 'MorniHosting Updates',
    description: `Updates für ${repo} (nur lesen)`,
    expires_in: String(TOKEN_DAYS),
    contents: 'read',
  });
  if (owner) params.set('target_name', owner);
  return `${NEW_TOKEN_URL}?${params.toString()}`;
};
const MS_PER_DAY = 86_400_000;

/** How the box looks: a problem with the token, it runs out soon, or all fine. */
const BOX_LOOKS = {
  problem: 'border-destructive/40 bg-destructive-soft',
  soon: 'border-warning/40 bg-warning-soft',
  ok: 'border-border',
} as const;

/** Days until the token runs out, or null when it never does / is unknown. */
const daysLeft = (expiresAt: string | null): number | null =>
  expiresAt ? Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / MS_PER_DAY)) : null;

/**
 * The GitHub token for the private repository: whether one is set, when it runs out, what GitHub thinks of it,
 * and a field to enter or replace it. The token itself is never shown again.
 */
export function GithubTokenBox({ info }: { info: UpdateInfo }): ReactElement {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (token: string) =>
      api<UpdateInfo>('/api/system/github-token', { method: 'PUT', body: { token } }),
    onSuccess: (fresh) => {
      setValue('');
      setEditing(false);
      toast.success(t('update.token.saved'));
      queryClient.setQueryData(updateQuery.queryKey, fresh);
    },
  });
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (value.trim()) save.mutate(value.trim());
  };

  const { token, checkProblem, repo } = info;
  // GitHub answered without a token: the repo is public right now, updates work without one.
  const publicNow = !token.set && checkProblem === null && !info.checkFailed && info.checkedAt !== null;
  const left = daysLeft(token.expiresAt);
  const soon = left !== null && left <= TOKEN_WARN_DAYS;
  const open = editing || !token.set || checkProblem !== null;
  const flags = { problem: checkProblem !== null, soon } as const;
  const look = (['problem', 'soon'] as const).find((key) => flags[key]) ?? 'ok';
  const expiry = [
    { when: soon, text: () => t('update.token.expiresSoon', { count: left ?? 0 }) },
    {
      when: token.expiresAt !== null,
      text: () => t('update.token.expires', { date: formatDate(token.expiresAt ?? '') }),
    },
    { when: true, text: () => t('update.token.noExpiry') },
  ].find((option) => option.when);

  return (
    <div className={cn('grid min-w-0 gap-3 rounded-[12px] border px-3 py-3 text-sm', BOX_LOOKS[look])}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <KeyRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <b className="font-semibold">{t('update.token.title')}</b>
        {token.set ? (
          <span className="min-w-0 text-muted-foreground">
            {t('update.token.set')} · {t(`update.token.source.${token.source ?? 'env'}`)} · {expiry?.text()}
          </span>
        ) : (
          <span className="text-muted-foreground">{t('update.token.missing')}</span>
        )}
        {token.set && !open ? (
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setEditing(true)}>
            {t('update.token.replace')}
          </Button>
        ) : null}
      </div>

      {checkProblem ? (
        <p role="alert" className="flex items-start gap-2 font-semibold">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
          {t(`update.token.problem.${checkProblem}`, { repo })}
        </p>
      ) : null}

      {open ? (
        <>
          {token.set || checkProblem === 'private' ? null : (
            <p className="text-muted-foreground">
              {t(publicNow ? 'update.token.publicNow' : 'update.token.intro')}
            </p>
          )}
          <p className="text-muted-foreground">{t('update.token.howTo', { repo })}</p>
          <Button asChild variant="outline" size="sm" className="justify-self-start">
            <a href={newTokenUrl(repo)} target="_blank" rel="noreferrer">
              <ExternalLink />
              {t('update.token.create')}
            </a>
          </Button>
          <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
            <Field id="github-token" label={t('update.token.field')} className="min-w-0 flex-1 basis-56">
              <Input
                id="github-token"
                type="password"
                value={value}
                placeholder={t('update.token.placeholder')}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                required
              />
            </Field>
            <Button type="submit" disabled={save.isPending || !value.trim()}>
              <Save />
              {t('update.token.save')}
            </Button>
            {editing ? (
              <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                {t('update.token.cancel')}
              </Button>
            ) : null}
          </form>
          <p className="-mt-1 text-[13px] text-muted-foreground">{t('update.token.hidden')}</p>
          {save.error ? (
            <p role="alert" className="rounded-[10px] bg-destructive-soft px-3 py-2">
              {errorText(save.error)}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
