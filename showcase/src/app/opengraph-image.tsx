import { renderOgImage, OG_SIZE } from '@/lib/ogImage';
import stats from '@/data/stats.generated.json';

export const runtime = 'edge';
export const alt = 'Suwappu: swap across 45 chains and check the route before you sign';
export const size = OG_SIZE;
export const contentType = 'image/png';

// The card carries the same claim as the page h1 and title. It used to read
// "Cross-chain trading for AI agents and humans", which was a third positioning
// on top of the title and the og:title.
export default function Image() {
  return renderOgImage(
    `Swap across ${stats.platformChains} chains. Check the route before you sign.`
  );
}
