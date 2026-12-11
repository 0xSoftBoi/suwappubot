import type { Metadata } from 'next';
import SummerNav from '@/components/SummerNav';
import SummerFooter from '@/components/SummerFooter';
import { ProblemStrip } from '@/components/v3';
import {
  LADDER,
  LADDER_STATS,
  LADDER_UPDATED,
  MOVING_LEVEL,
  assertLadder,
} from '@/data/ladder';
import styles from './ladder.module.css';
import '../sales-v3.css';
import '../solve/solve-v3.css';

// Build gate: the page's whole claim is that exactly one level moves funds.
assertLadder();

const SITE_ORIGIN = 'https://suwappu.bot';
const URL_ = `${SITE_ORIGIN}/ladder`;

export const metadata: Metadata = {
  title: { absolute: LADDER.title },
  description: LADDER.metaDescription,
  keywords: [
    'agent execution authority',
    'MCP crypto tools read-only',
    'give AI agent wallet access safely',
    'unsigned transaction API',
    'agent spend policy',
  ],
  alternates: { canonical: URL_ },
  openGraph: {
    type: 'website',
    url: URL_,
    title: LADDER.title,
    description: LADDER.metaDescription,
    siteName: 'Suwappu',
  },
  twitter: { card: 'summary_large_image', title: LADDER.title, description: LADDER.metaDescription },
};

const ld = (o: unknown) => JSON.stringify(o).replace(/</g, '\\u003c');
const ORG = { '@type': 'Organization', name: 'Suwappu', url: SITE_ORIGIN };

export default function LadderPage() {
  const d = LADDER;
  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'TechArticle',
      headline: d.h1,
      description: d.answer,
      url: URL_,
      mainEntityOfPage: URL_,
      dateModified: LADDER_UPDATED,
      author: ORG,
      publisher: ORG,
    },
    {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: d.faq.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    },
  ];

  return (
    <div className="summer-page docs-shell institutional-page v3-tone-light sv3-page sv" data-audience="developer">
      {jsonLd.map((o, i) => (
        <script key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: ld(o) }} />
      ))}
      <SummerNav />
      <main id="main-content">
        <div className="summer-shell mkt-page">
          <div className="sv3-heroband sv-heroband">
            <header className="sv-hero">
              <div className="sv-hero__main">
                <p className="sv-meta">
                  <span className="sv-chip">Execution authority</span>
                  <span>
                    Last updated <time dateTime={LADDER_UPDATED}>{LADDER_UPDATED}</time>
                  </span>
                </p>
                <h1 className="sv-h1">{d.h1}</h1>
                <div className="sv-answer">
                  <span className="sv-answer__label">Short answer</span>
                  <p>{d.answer}</p>
                </div>
                <div className="sv-actions">
                  <a className="summer-button summer-button--primary" href={d.cta.href}>
                    {d.cta.label}
                  </a>
                  <a className="summer-button summer-button--secondary" href={d.secondaryCta.href}>
                    {d.secondaryCta.label}
                  </a>
                </div>
                <p className={styles.statsline}>
                  The same engine fronts {LADDER_STATS.platformChains} platform chains,{' '}
                  {LADDER_STATS.agentApiChains} on the Agent API and {LADDER_STATS.routers} routing
                  venues. Counts generated {LADDER_STATS.generatedAt}.
                </p>
              </div>
            </header>
          </div>

          {/* The authority table gets the shell width; prose keeps its 54rem measure. */}
          <div className={styles.wideBody}>
            <section className="sv-sec" aria-labelledby="ladder-h">
              <h2 id="ladder-h">The five levels</h2>
              <p className="sv-lede">
                Read down the right-hand column, not across. It is the only column that answers the
                question an operator actually asks: what can this call do if it goes wrong?
              </p>
              <ol className={styles.levels}>
                {d.levels.map((l) => (
                  <li
                    key={l.n}
                    className={`${styles.level} ${l.movesFunds ? styles.levelMoving : ''}`}
                  >
                    <span className={`${styles.n} ${l.movesFunds ? styles.nMoving : ''}`}>{l.n}</span>
                    <div className={styles.body}>
                      <h3 className={styles.name}>{l.name}</h3>
                      <p className={styles.what}>{l.what}</p>
                      <ul className={styles.surfaces} aria-label={`Surfaces at level ${l.n}`}>
                        {l.surfaces.map((s) => (
                          <li key={s}>{s}</li>
                        ))}
                      </ul>
                    </div>
                    <div className={styles.auth}>
                      <span
                        className={`${styles.badge} ${
                          l.tone === 'moves'
                            ? styles.badgeYes
                            : l.tone === 'unsigned'
                              ? styles.badgeUnsigned
                              : styles.badgeNo
                        }`}
                      >
                        {l.badge}
                      </span>
                      <p className={styles.note}>{l.note}</p>
                    </div>
                  </li>
                ))}
              </ol>
              <p className={styles.footnote}>
                Level {MOVING_LEVEL.n} is the only level that can move funds. Every other row is
                read-only or returns something unsigned for you to sign.
              </p>
            </section>
          </div>

          <div className="sv-body">
            <section className="sv-sec" aria-labelledby="why-h">
              <h2 id="why-h">{d.why.heading}</h2>
              <p className="sv-lede">{d.why.intro}</p>
              <ul className="sv-tiles">
                {d.why.items.map((w) => (
                  <li key={w.title}>
                    <div className="v3-tile sv-tile">
                      <span className="v3-tile__body">
                        <span className="v3-tile__title">{w.title}</span>
                        <span className="v3-tile__text">{w.body}</span>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </section>

            <section className="sv-sec" aria-labelledby="start-h">
              <h2 id="start-h">{d.walkthrough.heading}</h2>
              <p className="sv-lede">{d.walkthrough.intro}</p>
              <ol className={styles.steps}>
                {d.walkthrough.steps.map((s) => (
                  <li key={s.title}>
                    <strong>{s.title}</strong>
                    <span>{s.body}</span>
                  </li>
                ))}
              </ol>
              <pre className={styles.code} aria-label={d.walkthrough.code.label}>
                <code>{d.walkthrough.code.code}</code>
              </pre>
            </section>

            <section className="sv-sec sv-limits" aria-labelledby="limits-h">
              <p className="sv-limits__kicker">Stated plainly</p>
              <h2 id="limits-h">What this does not do</h2>
              <ul>
                {d.limits.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </section>

            <section className="sv-sec" aria-labelledby="faq-h">
              <h2 id="faq-h">Before you wire it in</h2>
              <dl className="sv-faqlist">
                {d.faq.map((f) => (
                  <div key={f.q}>
                    <dt>{f.q}</dt>
                    <dd>{f.a}</dd>
                  </div>
                ))}
              </dl>
            </section>

            <section className="sv-sec" aria-labelledby="proof-h">
              <h2 id="proof-h">Check it yourself</h2>
              <ul className="sv-proof">
                {d.proof.map((p) => (
                  <li key={p.href}>
                    <a href={p.href}>
                      {p.label} <span aria-hidden="true">↗</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          <ProblemStrip
            surface="ladder"
            slugs={[
              'give-claude-crypto-wallet-safely',
              'simulate-swap-before-signing',
              'mcp-server-for-crypto-swaps',
              'idempotent-agent-swaps',
            ]}
          />
        </div>
      </main>
      <SummerFooter />
    </div>
  );
}
