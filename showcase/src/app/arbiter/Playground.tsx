'use client';

import { useState } from 'react';
import CopyButton from './CopyButton';
import styles from './arbiter.module.css';

const API = process.env.NEXT_PUBLIC_ARBITER_API ?? 'https://api.suwappu.bot';
const OPS = ['exists', 'eq', 'gte_int', 'lte_int', 'contains'] as const;
type Op = (typeof OPS)[number];
type Check = { path: string; op: Op; value: string };

const RPC_BODY = JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'query',
  params: { request_type: 'view_account', finality: 'final', account_id: 'suwappu-arb3.testnet' },
});

const TEMPLATES: { key: string; label: string; url: string; method: 'GET' | 'POST'; body: string; checks: Check[] }[] = [
  {
    key: 'near', label: 'On-chain balance', url: 'https://rpc.testnet.near.org', method: 'POST', body: RPC_BODY,
    checks: [{ path: '/result/amount', op: 'gte_int', value: '1000000000000000000000000' }],
  },
  {
    key: 'json', label: 'API field', url: 'https://api.github.com/repos/near/near-sdk-rs', method: 'GET', body: '',
    checks: [{ path: '/full_name', op: 'eq', value: 'near/near-sdk-rs' }, { path: '/archived', op: 'eq', value: 'false' }],
  },
  {
    key: 'fail', label: 'A claim that fails', url: 'https://rpc.testnet.near.org', method: 'POST', body: RPC_BODY,
    checks: [{ path: '/result/amount', op: 'gte_int', value: '1000000000000000000000000000000' }],
  },
];

type Result = {
  verdict: 'pass' | 'fail'; reason: string; evidence_hash: string; url_hash: string;
  http_status: number; pinned_wasm_sha256: string; attested: false;
};

/** eq values: true/false/integers are sent typed, everything else as a string (the evaluator is strict). */
function typed(v: string): string | boolean | number {
  if (v === 'true') return true;
  if (v === 'false') return false;
  return /^-?\d{1,15}$/.test(v) ? Number(v) : v;
}

function toChecks(cs: Check[]) {
  return cs.map((c) => (c.op === 'exists' ? { path: c.path, op: c.op } : { path: c.path, op: c.op, value: c.op === 'eq' ? typed(c.value) : c.value }));
}

export default function Playground() {
  const [t, setT] = useState(0);
  const [url, setUrl] = useState(TEMPLATES[0].url);
  const [method, setMethod] = useState<'GET' | 'POST'>(TEMPLATES[0].method);
  const [body, setBody] = useState(TEMPLATES[0].body);
  const [checks, setChecks] = useState<Check[]>(TEMPLATES[0].checks);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const pick = (i: number) => {
    const x = TEMPLATES[i];
    setT(i); setUrl(x.url); setMethod(x.method); setBody(x.body); setChecks(x.checks); setRes(null); setErr(null);
  };
  const setCheck = (i: number, patch: Partial<Check>) => setChecks((cs) => cs.map((c, n) => (n === i ? { ...c, ...patch } : c)));

  async function run() {
    setBusy(true); setErr(null); setRes(null);
    try {
      const r = await fetch(`${API}/hackathon/arbiter/preview`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, method, body: method === 'POST' ? body : undefined, checks: toChecks(checks) }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) setErr(r.status === 429 ? 'Too many tries. Wait a minute.' : r.status === 404 || r.status === 503 ? 'The live preview is not switched on for this deployment.' : `Rejected: ${j.error ?? r.status}`);
      else setRes(j as Result);
    } catch {
      setErr('Could not reach the preview service.');
    } finally {
      setBusy(false);
    }
  }

  const cmd = res ? `curl -s -X POST ${API}/hackathon/arbiter/preview -H 'content-type: application/json' -d '${JSON.stringify({ url, method, body: method === 'POST' ? body : undefined, checks: toChecks(checks) })}'` : '';

  return (
    <section className={styles.play} id="try" aria-labelledby="try-h">
      <h2 id="try-h" className={styles.h2}>Try your own claim</h2>
      <p className={styles.body}>
        Point it at any public HTTPS JSON endpoint and write up to four checks. The same evaluator code the arbiter runs judges the response.
        This is a preview: Suwappu fetches the page and nothing is settled or attested.
      </p>

      <div className={styles.tabs} role="tablist" aria-label="Start from an example">
        {TEMPLATES.map((x, i) => (
          <button key={x.key} role="tab" type="button" aria-selected={i === t} className={`${styles.tab} ${i === t ? styles.tabOn : ''}`} onClick={() => pick(i)}>
            {x.label}
          </button>
        ))}
      </div>

      <div className={styles.form}>
        <div className={styles.row}>
          <select aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value as 'GET' | 'POST')} className={styles.input}>
            <option>GET</option><option>POST</option>
          </select>
          <input aria-label="URL" className={`${styles.input} ${styles.grow}`} value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} />
        </div>
        {method === 'POST' && (
          <textarea aria-label="Request body" className={styles.input} rows={3} value={body} maxLength={512} onChange={(e) => setBody(e.target.value)} spellCheck={false} />
        )}
        {checks.map((c, i) => (
          <div className={styles.row} key={i}>
            <input aria-label={`Check ${i + 1} path`} className={`${styles.input} ${styles.grow}`} value={c.path} placeholder="/result/amount" onChange={(e) => setCheck(i, { path: e.target.value })} spellCheck={false} />
            <select aria-label={`Check ${i + 1} operator`} className={styles.input} value={c.op} onChange={(e) => setCheck(i, { op: e.target.value as Op })}>
              {OPS.map((o) => <option key={o}>{o}</option>)}
            </select>
            {c.op !== 'exists' && (
              <input aria-label={`Check ${i + 1} value`} className={`${styles.input} ${styles.grow}`} value={c.value} onChange={(e) => setCheck(i, { value: e.target.value })} spellCheck={false} />
            )}
            {checks.length > 1 && (
              <button type="button" className={styles.btnGhost} aria-label={`Remove check ${i + 1}`} onClick={() => setChecks((cs) => cs.filter((_, n) => n !== i))}>×</button>
            )}
          </div>
        ))}
        <div className={styles.row}>
          {checks.length < 4 && (
            <button type="button" className={styles.btnGhost} onClick={() => setChecks((cs) => [...cs, { path: '', op: 'exists', value: '' }])}>Add a check</button>
          )}
          <button type="button" className={styles.btnPrimary} onClick={run} disabled={busy}>{busy ? 'Checking…' : 'Run the check'}</button>
        </div>
      </div>

      <div aria-live="polite">
        {err && <p className={styles.playErr}>{err}</p>}
        {res && (
          <div className={styles.panel}>
            <p className={`${styles.result} ${res.verdict === 'fail' ? styles.resultHeld : ''}`}>{res.verdict === 'pass' ? 'Pass' : 'Fail'}</p>
            <p className={styles.summary}>
              Reason <code>{res.reason}</code>. The endpoint answered with HTTP {res.http_status}. Preview only: not run in the enclave, nothing was settled.
            </p>
            <dl className={styles.meta}>
              <div><dt>Evidence hash</dt><dd><code>{res.evidence_hash ? `${res.evidence_hash.slice(0, 10)}…${res.evidence_hash.slice(-6)}` : 'none'}</code>{res.evidence_hash && <CopyButton value={res.evidence_hash} label="Copy evidence hash" />}</dd></div>
              <div><dt>Evaluator pinned as</dt><dd><code>sha256 {res.pinned_wasm_sha256.slice(0, 8)}…{res.pinned_wasm_sha256.slice(-4)}</code></dd></div>
            </dl>
            <CopyButton value={cmd} label="Copy as a curl command" />
          </div>
        )}
      </div>
    </section>
  );
}
