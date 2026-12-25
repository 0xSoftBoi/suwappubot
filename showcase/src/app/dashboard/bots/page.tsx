'use client';

/**
 * Hosted Telegram bots: describe one, check the proposal, connect it with a
 * BotFather token. The API (api-ts/src/routes/tenantBots.ts) is off by default,
 * so this page is not linked from the dashboard and says so when it gets a 404.
 */

import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { API_BASE_URL } from '@/lib/links';
import { useDashboardAuth } from '../auth-context';
import styles from '../dashboard.module.css';

interface Automation {
  id: string; name: string; enabled: boolean; cron: string; chat_id: string | null; next_run_at: string | null;
}
interface Bot {
  id: string;
  name: string;
  status: 'draft' | 'live' | 'paused';
  telegram_username: string | null;
  branding: { tagline?: string; mark?: string; footer?: string; links?: { label: string; url: string }[] };
  skills: string[];
  token_symbol: string | null;
  token_chain: string | null;
  token_address: string | null;
  messages_handled: number;
  automations?: Automation[];
  runs?: { id: string; status: string; reason: string | null; started_at: string }[];
}
interface Blueprint {
  name: string; tagline?: string; mark?: string; skills: string[];
  post: { name: string; cron: string } | null;
  summary: string;
}

const STATUS = { draft: 'Not connected', live: 'Live', paused: 'Paused' } as const;
const CHAINS = ['base', 'ethereum', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'solana'];
const SKILLS: Record<string, string> = {
  price: 'Price and 24h change', chart: 'Chart link', buy: 'Buy button', activity: '24h buys and sells',
};
const EXAMPLES = [
  'Show our token price and let people buy it in one tap',
  'Price, chart and a daily recap post for the community',
];

type Api = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function useApi(): Api {
  const { auth } = useDashboardAuth();
  return useCallback(async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const res = await fetch(`${API_BASE_URL}${path}`, {
      method,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(auth.kind === 'token' ? { Authorization: `Bearer ${auth.value}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(data?.message ?? 'That did not work. Please try again.', res.status);
    return data as T;
  }, [auth]);
}

/** Runs one request at a time and keeps its error message. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); }
    catch (e) { setError(e instanceof Error ? e.message : 'That did not work. Please try again.'); }
    finally { setBusy(false); }
  };
  return { busy, error, run };
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className={styles.fieldLabel}><span className={styles.fieldLabelText}>{label}</span>{children}</label>;
}

function ErrorText({ children }: { children: string | null }) {
  return children ? <p className={styles.onboardError} role="alert">{children}</p> : null;
}

/** Create or edit a bot. A blueprint or an existing bot fills it in. */
function BotForm({ orgId, api, bot, blueprint, brief, onSaved }: {
  orgId: string; api: Api; bot?: Bot; blueprint?: Blueprint; brief?: string; onSaved: (bot: Bot) => void;
}) {
  const from = bot
    ? { name: bot.name, tagline: bot.branding.tagline, mark: bot.branding.mark, skills: bot.skills }
    : blueprint;
  const [skills, setSkills] = useState(from?.skills ?? []);
  const { busy, error, run } = useAction();

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const value = (key: string) => String(form.get(key) ?? '').trim();
    void run(async () => {
      const data = await api<{ bot: Bot }>(
        `/v1/orgs/${orgId}/bots${bot ? `/${bot.id}` : ''}`,
        bot ? 'PUT' : 'POST',
        {
          name: value('name'),
          tagline: value('tagline'),
          mark: value('mark'),
          footer: value('footer'),
          links: value('link') ? [{ label: 'Website', url: value('link') }] : [],
          skills,
          token_symbol: value('symbol'),
          token_chain: value('chain'),
          token_address: value('address'),
          ...(bot ? {} : { brief, post: blueprint?.post ?? null }),
        },
      );
      onSaved(data.bot);
    });
  }

  return (
    <form onSubmit={submit}>
      <Field label="Name"><input className={styles.fieldInput} name="name" required maxLength={120} defaultValue={from?.name} /></Field>
      <Field label="Tagline"><input className={styles.fieldInput} name="tagline" maxLength={160} defaultValue={from?.tagline} /></Field>
      <Field label="Emoji"><input className={styles.fieldInput} name="mark" maxLength={8} defaultValue={from?.mark} /></Field>
      <Field label="Token symbol"><input className={styles.fieldInput} name="symbol" maxLength={32} defaultValue={bot?.token_symbol ?? ''} placeholder="PEPE" /></Field>
      <Field label="Chain">
        <select className={styles.fieldInput} name="chain" defaultValue={bot?.token_chain ?? 'base'}>
          {CHAINS.map((c) => <option key={c}>{c}</option>)}
        </select>
      </Field>
      <Field label="Token address"><input className={styles.fieldInput} name="address" maxLength={100} defaultValue={bot?.token_address ?? ''} placeholder="0x…" /></Field>
      <Field label="Website"><input className={styles.fieldInput} name="link" type="url" pattern="https://.*" title="Starts with https://" defaultValue={bot?.branding.links?.[0]?.url} placeholder="https://" /></Field>
      <Field label="Last line of every message"><input className={styles.fieldInput} name="footer" maxLength={120} defaultValue={bot?.branding.footer} /></Field>
      <fieldset style={{ border: 0, padding: 0, margin: '0 0 14px' }}>
        <legend className={styles.fieldLabelText}>Commands</legend>
        {Object.entries(SKILLS).map(([key, label]) => (
          <label key={key} style={{ display: 'block', padding: '4px 0' }}>
            <input
              type="checkbox"
              checked={skills.includes(key)}
              onChange={(e) => setSkills((s) => (e.target.checked ? [...s, key] : s.filter((k) => k !== key)))}
            />{' '}<span className={styles.mono}>/{key}</span> {label}
          </label>
        ))}
      </fieldset>
      <button className={styles.onboardBtn} disabled={busy}>{busy ? 'Saving…' : bot ? 'Save changes' : 'Create bot'}</button>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}

function Composer({ orgId, api, onCreated }: { orgId: string; api: Api; onCreated: (bot: Bot) => void }) {
  const [brief, setBrief] = useState('');
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null);
  const { busy, error, run } = useAction();

  const compose = () => run(async () => {
    const data = await api<{ blueprint: Blueprint }>(`/v1/orgs/${orgId}/bots/compose`, 'POST', { brief });
    setBlueprint(data.blueprint);
  });

  return (
    <section className={styles.card}>
      <div className={styles.cardHead}><h2 className={styles.cardTitle}>New bot</h2></div>
      <Field label="What should it do?">
        <textarea className={styles.fieldInput} style={{ minHeight: 90, padding: 12 }} maxLength={4000}
          value={brief} onChange={(e) => setBrief(e.target.value)} placeholder={EXAMPLES[0]} />
      </Field>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
        {EXAMPLES.map((ex) => <button key={ex} type="button" className={styles.actionBtn} onClick={() => setBrief(ex)}>{ex}</button>)}
      </div>
      <button className={styles.onboardBtn} onClick={compose} disabled={busy || !brief.trim()}>
        {busy ? 'Designing…' : blueprint ? 'Design again' : 'Design my bot'}
      </button>
      <ErrorText>{error}</ErrorText>
      {blueprint && (
        <div style={{ marginTop: 24 }}>
          <p className={styles.onboardLead}>{blueprint.summary} Check it, add your token, then create the bot.</p>
          <BotForm
            key={JSON.stringify(blueprint)} orgId={orgId} api={api} blueprint={blueprint} brief={brief}
            onSaved={(bot) => { setBlueprint(null); setBrief(''); onCreated(bot); }}
          />
        </div>
      )}
    </section>
  );
}

function ScheduledPost({ path, api, post, onSaved }: { path: string; api: Api; post: Automation; onSaved: () => void }) {
  const [chat, setChat] = useState(post.chat_id ?? '');
  const [cron, setCron] = useState(post.cron);
  const { busy, error, run } = useAction();
  const save = (enabled: boolean) => run(async () => {
    await api(`${path}/automations/${post.id}`, 'PUT', { enabled, cron, chat_id: chat.trim() || null });
    onSaved();
  });
  return (
    <div>
      <Field label="Post to (chat id or @channel; add the bot to it first)">
        <input className={styles.fieldInput} value={chat} onChange={(e) => setChat(e.target.value)} placeholder="@yourchannel" />
      </Field>
      <Field label="Schedule (cron, UTC)">
        <input className={styles.fieldInput} value={cron} onChange={(e) => setCron(e.target.value)} />
      </Field>
      <button className={styles.actionBtn} disabled={busy} onClick={() => save(!post.enabled)}>
        {post.enabled ? 'Turn off' : 'Turn on'}
      </button>{' '}
      {post.enabled && <button className={styles.actionBtn} disabled={busy} onClick={() => save(true)}>Save</button>}
      {post.next_run_at && <p>Next post: {new Date(post.next_run_at).toLocaleString()}</p>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

function BotDetail({ orgId, api, botId, onChanged, onDeleted }: {
  orgId: string; api: Api; botId: string; onChanged: () => void; onDeleted: () => void;
}) {
  const path = `/v1/orgs/${orgId}/bots/${botId}`;
  const [bot, setBot] = useState<Bot | null>(null);
  const [health, setHealth] = useState<string | null>(null);
  const [token, setToken] = useState('');
  const { busy, error, run } = useAction();

  const load = useCallback(async () => {
    const { bot: fresh } = await api<{ bot: Bot }>(path);
    setBot(fresh);
    // Advisory: the page works without Telegram's answer.
    setHealth(fresh.status === 'live'
      ? await api<{ health: { summary: string } }>(`${path}/health`).then((d) => d.health.summary, () => null)
      : null);
  }, [api, path]);
  useEffect(() => { void load().catch(() => setHealth(null)); }, [load]);

  if (!bot) return <section className={styles.card}>Loading…</section>;
  const act = (suffix: string, method: string, body?: unknown) => run(async () => {
    await api(`${path}${suffix}`, method, body);
    setToken('');
    if (method === 'DELETE') onDeleted();
    else { await load(); onChanged(); }
  });

  return (
    <section className={styles.card}>
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>{bot.name}{bot.telegram_username ? ` (@${bot.telegram_username})` : ''}</h2>
        <span>{STATUS[bot.status]}</span>
      </div>
      {health && <p>Telegram: {health}</p>}

      <h3 className={styles.cardTitle}>{bot.status === 'draft' ? 'Connect it to Telegram' : 'Replace the token'}</h3>
      {bot.status === 'draft' && (
        <p className={styles.onboardLead}>
          Send /newbot to <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>, then paste
          the token it gives you. We store it encrypted and never show it again.
        </p>
      )}
      <Field label="BotFather token">
        <input className={styles.fieldInput} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
      </Field>
      <button className={styles.onboardBtn} disabled={busy || !token.trim()} onClick={() => act('/token', 'POST', { token })}>
        {busy ? 'Working…' : 'Connect'}
      </button>
      <ErrorText>{error}</ErrorText>

      {(bot.automations ?? []).map((post) => (
        <div key={post.id} style={{ marginTop: 24 }}>
          <h3 className={styles.cardTitle}>{post.name}</h3>
          <ScheduledPost key={`${post.enabled}${post.cron}${post.chat_id}`} path={path} api={api} post={post} onSaved={() => void load()} />
        </div>
      ))}
      {(bot.runs ?? []).length > 0 && (
        <ul>
          {bot.runs!.map((r) => (
            <li key={r.id}>{new Date(r.started_at).toLocaleString()}: {r.status}{r.reason ? `, ${r.reason}` : ''}</li>
          ))}
        </ul>
      )}

      <details style={{ margin: '24px 0' }}>
        <summary>Edit</summary>
        <BotForm orgId={orgId} api={api} bot={bot} onSaved={() => { void load(); onChanged(); }} />
      </details>
      {bot.status !== 'draft' && (
        <button className={styles.actionBtn} disabled={busy} onClick={() => act(bot.status === 'live' ? '/pause' : '/resume', 'POST')}>
          {bot.status === 'live' ? 'Pause' : 'Resume'}
        </button>
      )}{' '}
      <button className={styles.actionBtn} disabled={busy}
        onClick={() => window.confirm(`Delete ${bot.name}? This cannot be undone.`) && act('', 'DELETE')}>
        Delete
      </button>
    </section>
  );
}

export default function BotsPage() {
  const api = useApi();
  const [orgId, setOrgId] = useState<string | null>(null);
  const [bots, setBots] = useState<Bot[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'no-org' | 'off' | 'error'>('loading');

  const refresh = useCallback(async (org: string) => {
    setBots((await api<{ bots: Bot[] }>(`/v1/orgs/${org}/bots`)).bots);
  }, [api]);

  useEffect(() => {
    let alive = true;
    (async () => {
      let org: string | undefined;
      try {
        // No workspace is a normal state, and this route answers it with an error.
        org = await api<{ org?: { id: string } }>('/enterprise/orgs/me').then((d) => d.org?.id, (e) => {
          if (e instanceof ApiError && e.status < 500) return undefined;
          throw e;
        });
        if (org) await refresh(org);
        if (!alive) return;
        setOrgId(org ?? null);
        setState(org ? 'ready' : 'no-org');
      } catch (e) {
        if (alive) setState(org && e instanceof ApiError && e.status === 404 ? 'off' : 'error');
      }
    })();
    return () => { alive = false; };
  }, [api, refresh]);

  if (state !== 'ready' || !orgId) {
    return (
      <div className={`${styles.shell} ${styles.stateBox}`}>
        {state === 'loading' && 'Loading…'}
        {state === 'off' && 'Hosted bots are not available yet.'}
        {state === 'error' && 'We couldn’t load your bots. Please try again in a moment.'}
        {state === 'no-org' && <span>Bots belong to a workspace. <Link href="/dashboard">Create one</Link> first.</span>}
      </div>
    );
  }
  return (
    <div className={styles.shell}>
      <h1 className={styles.onboardTitle}>Telegram bots</h1>
      <p className={styles.onboardLead}>A bot under your own name that answers your community about your token. We host it.</p>
      <Composer orgId={orgId} api={api} onCreated={(bot) => { setSelected(bot.id); void refresh(orgId); }} />
      {bots.length > 0 && (
        <section className={styles.card}>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead><tr><th>Bot</th><th>Status</th><th>Messages</th><th /></tr></thead>
              <tbody>
                {bots.map((b) => (
                  <tr key={b.id}>
                    <td>{b.name}</td>
                    <td>{STATUS[b.status]}</td>
                    <td>{b.messages_handled.toLocaleString()}</td>
                    <td><button className={styles.actionBtn} onClick={() => setSelected(b.id)}>Open</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {selected && (
        <BotDetail
          key={selected} orgId={orgId} api={api} botId={selected}
          onChanged={() => void refresh(orgId)}
          onDeleted={() => { setSelected(null); void refresh(orgId); }}
        />
      )}
    </div>
  );
}
