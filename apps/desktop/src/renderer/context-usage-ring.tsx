const CENTER = 10;
const RADIUS = 7.2;
const THICKNESS = 3.8;
const CORNER = 1;
const INNER = RADIUS - THICKNESS / 2;
const OUTER = RADIUS + THICKNESS / 2;

const point = (radius: number, angle: number) =>
  `${(CENTER + radius * Math.cos(angle)).toFixed(4)} ${(CENTER + radius * Math.sin(angle)).toFixed(4)}`;

/** The filled share as an outline whose rounded corners stay INSIDE the share:
 *  the path is inset by the corner radius and its round-joined stroke fills it
 *  back out, where a round line cap would run past both ends. */
function filledArc(percent: number): { d: string; corner: number } {
  const share = Math.min(100, Math.max(0, percent)) / 100;
  if (share === 0) return { d: '', corner: 0 };
  if (share === 1) {
    const outer = OUTER - CORNER;
    const inner = INNER + CORNER;
    const circle = (radius: number, sweep: 0 | 1) =>
      `M${point(radius, 0)}A${radius} ${radius} 0 0 ${sweep} ${point(radius, Math.PI)}A${radius} ${radius} 0 0 ${sweep} ${point(radius, 0)}Z`;
    return { d: circle(outer, 1) + circle(inner, 0), corner: CORNER };
  }
  const angle = share * 2 * Math.PI;
  // A short share narrows its corners until both fit side by side at the inner edge.
  const half = Math.sin(Math.min(angle, Math.PI) / 2);
  const corner = half < 1 ? Math.min(CORNER, (INNER * half) / (1 - half)) : CORNER;
  const outer = OUTER - corner;
  const inner = INNER + corner;
  const outerInset = Math.asin(corner / outer);
  const innerInset = Math.asin(corner / inner);
  const large = (inset: number) => (angle - 2 * inset > Math.PI ? 1 : 0);
  return {
    d:
      `M${point(outer, outerInset)}A${outer} ${outer} 0 ${large(outerInset)} 1 ${point(outer, angle - outerInset)}` +
      `L${point(inner, angle - innerInset)}A${inner} ${inner} 0 ${large(innerInset)} 0 ${point(inner, innerInset)}Z`,
    corner,
  };
}

/** The context gauge's ring; the stylesheet turns it to start at 12 o'clock. */
export function ContextUsageRing({ percent }: { percent: number }) {
  const { d, corner } = filledArc(percent);
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <circle className="context-usage-track" cx={CENTER} cy={CENTER} r={RADIUS} strokeWidth={THICKNESS} />
      <path
        className="context-usage-value"
        data-percent={percent}
        d={d}
        strokeWidth={2 * corner}
        strokeLinejoin="round"
      />
    </svg>
  );
}
