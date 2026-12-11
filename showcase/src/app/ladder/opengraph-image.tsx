import { ImageResponse } from 'next/og';

/**
 * Share card for /ladder.
 *
 * Deliberately not the shared renderOgImage(): that one is the cyan cosmic style
 * with a single tagline. This page's whole content is the five-level boundary, so
 * the card carries the levels themselves — a link that expands into the same
 * claim the page makes. Cream and persimmon to match the page it lands on.
 */
export const runtime = 'edge';
export const alt = 'Suwappu execution levels: four of five cannot move funds';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const LEVELS = [
  { n: '00', name: 'Discover', badge: 'read-only' },
  { n: '01', name: 'Quote', badge: 'read-only' },
  { n: '02', name: 'Simulate', badge: 'nothing signed' },
  { n: '03', name: 'Prepare', badge: 'nothing signed' },
  { n: '04', name: 'Managed execute', badge: 'can move funds' },
];

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          background: '#FAF3E6',
          padding: '64px 68px',
        }}
      >
        {/* header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                background: 'linear-gradient(145deg, #F6A93C, #C9731D)',
              }}
            />
            <span style={{ fontSize: 30, fontWeight: 700, letterSpacing: '-0.03em', color: '#17324A' }}>
              suwappu
            </span>
          </div>
          <span
            style={{
              fontSize: 15,
              letterSpacing: '0.16em',
              color: '#8A7355',
            }}
          >
            EXECUTION AUTHORITY
          </span>
        </div>

        {/* claim */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            fontSize: 68,
            lineHeight: 1.06,
            letterSpacing: '-0.03em',
            color: '#17324A',
          }}
        >
          <span>Four of the five levels</span>
          <span style={{ color: '#C9731D' }}>cannot move your money.</span>
        </div>

        {/* the ladder */}
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {LEVELS.map((l) => {
            const moves = l.badge === 'can move funds';
            return (
              <div
                key={l.n}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 0',
                  borderTop: '1px solid rgba(23,50,74,0.14)',
                  ...(moves ? { borderBottom: '1px solid rgba(23,50,74,0.14)' } : {}),
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '18px' }}>
                  <span style={{ fontSize: 17, color: moves ? '#C9731D' : '#C08F55', width: 30 }}>
                    {l.n}
                  </span>
                  <span style={{ fontSize: 24, fontWeight: 600, color: '#17324A' }}>{l.name}</span>
                </div>
                <span
                  style={{
                    fontSize: 14,
                    letterSpacing: '0.08em',
                    padding: '6px 13px',
                    borderRadius: 999,
                    background: moves ? 'rgba(201,115,29,0.20)' : 'rgba(94,156,111,0.18)',
                    color: moves ? '#7F3D0F' : '#2F5B40',
                  }}
                >
                  {l.badge.toUpperCase()}
                </span>
              </div>
            );
          })}
        </div>

        {/* footer */}
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 18, color: '#8A7355' }}>
          <span>suwappu.bot/ladder</span>
          <span>execute_swap over MCP prepares a transaction. It does not sign one.</span>
        </div>
      </div>
    ),
    { ...size }
  );
}
