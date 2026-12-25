/**
 * Typed access to ladder.json — the single source for /ladder.
 *
 * The page, the sitemap entry and the llms.txt section all read this module, so a level that changes
 * in the JSON changes everywhere at once. Do not restate the levels in a component.
 *
 * Invariant the page depends on: exactly one level has movesFunds === true. `assertLadder` fails the
 * build if that ever stops being true, because the entire claim of the page is that boundary.
 */
import raw from './ladder.json';
import stats from './stats.generated.json';

export type Surface = 'REST' | 'MCP' | 'SDK' | 'Managed SDK' | 'A2A';

export type Level = {
  n: string;
  name: string;
  what: string;
  surfaces: Surface[];
  movesFunds: boolean;
  badge: string;
  /** Which promise the badge makes: no transaction at all, an unsigned one, or a real one. */
  tone: 'read' | 'unsigned' | 'moves';
  note: string;
};

export type LadderData = {
  updated: string;
  slug: string;
  title: string;
  metaDescription: string;
  h1: string;
  answer: string;
  levels: Level[];
  why: { heading: string; intro: string; items: { title: string; body: string }[] };
  walkthrough: {
    heading: string;
    intro: string;
    steps: { title: string; body: string }[];
    code: { lang: string; label: string; code: string };
  };
  limits: string[];
  faq: { q: string; a: string }[];
  proof: { label: string; href: string }[];
  cta: { label: string; href: string };
  secondaryCta: { label: string; href: string };
};

export const LADDER = raw as unknown as LadderData;
export const LADDER_UPDATED = LADDER.updated;

/** Chain and venue counts come from the generated topology file, never from prose. */
export const LADDER_STATS = {
  platformChains: stats.platformChains as number,
  agentApiChains: stats.agentApiChains as number,
  routers: stats.routerCount as number,
  mcpTools: stats.mcpToolCount as number,
  generatedAt: stats.generatedAt as string,
};

export function assertLadder(d: LadderData = LADDER): void {
  const movers = d.levels.filter((l) => l.movesFunds);
  if (movers.length !== 1) {
    throw new Error(`ladder: expected exactly one level that moves funds, found ${movers.length}`);
  }
  if (d.levels.at(-1)?.movesFunds !== true) {
    throw new Error('ladder: the level that moves funds must be the last one');
  }
  for (const l of d.levels) {
    if (l.movesFunds !== (l.tone === 'moves')) {
      throw new Error(`ladder: level ${l.n} tone and movesFunds disagree`);
    }
  }
  const seen = new Set(d.levels.map((l) => l.n));
  if (seen.size !== d.levels.length) throw new Error('ladder: duplicate level numbers');
}

export const MOVING_LEVEL = LADDER.levels.find((l) => l.movesFunds) as Level;
