import { renderOgImage, OG_SIZE } from '@/lib/ogImage';
import stats from '@/data/stats.generated.json';

export const runtime = 'edge';
export const alt = 'Suwappu: cross-chain execution for agents, quoting to an unsigned transaction';
export const size = OG_SIZE;
export const contentType = 'image/png';

// The card carries the same claim as the page h1 and title. It used to read
// "Cross-chain trading for AI agents and humans", which was a third positioning
// on top of the title and the og:title.
export default function Image() {
  return renderOgImage(
    `Quote, simulate, then stop: cross-chain execution over ${stats.agentApiChains} chains.`
  );
}
