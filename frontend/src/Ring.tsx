import { advance, type GuardState, windowTotal } from "@mandate/sdk";

import { ada } from "./chain";

interface Props {
  state: GuardState;
  cap: bigint;
  buckets: number;
  bucketMs: number;
  now: number;
}

const SIZE = 520;
const C = SIZE / 2;
const R_IN = 96;
const R_BAR = 104;
const R_TRACK = 214;

function polar(r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
}

function arcPath(r: number, fraction: number): string {
  const f = Math.min(Math.max(fraction, 0), 0.9999);
  const [x0, y0] = polar(r, -90);
  const [x1, y1] = polar(r, -90 + f * 360);
  return `M ${x0} ${y0} A ${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${x1} ${y1}`;
}

/**
 * The guard's ring buffer, drawn as what it is: one bar per hour, the newest
 * at twelve o'clock and older hours running anticlockwise into the past. The
 * brass arc on the outer track is the share of the cap already used.
 */
export function Ring({ state, cap, buckets, bucketMs, now }: Props) {
  // Age the ring to the current hour, as the guard would on the next spend.
  const current = Math.max(Math.floor(now / bucketMs), state.head);
  const aged = advance(state, buckets, current, 0n);
  const total = windowTotal(aged);
  const step = 360 / buckets;
  const used = cap > 0n ? Number(total) / Number(cap) : 0;
  const left = cap > total ? cap - total : 0n;

  return (
    <figure className="ring" aria-labelledby="ring-caption">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={`${ada(total)} of ${ada(cap)} ada used in the last ${buckets} hours`}>
        <circle className="ring__track" cx={C} cy={C} r={R_TRACK} />
        <path className="ring__used" d={arcPath(R_TRACK, used)} />
        <circle className="ring__hub" cx={C} cy={C} r={R_IN - 8} />
        {aged.ring.map((amount, i) => {
          const deg = -90 - i * step;
          const length = amount > 0n ? Math.max(6, (Number(amount) / Number(cap)) * (R_TRACK - 14 - R_BAR)) : 0;
          const [x0, y0] = polar(R_BAR, deg);
          const [x1, y1] = polar(R_BAR + Math.max(length, 3), deg);
          return (
            <line
              key={i}
              className={amount > 0n ? (i === 0 ? "ring__bar ring__bar--now" : "ring__bar") : "ring__tick"}
              x1={x0}
              y1={y0}
              x2={x1}
              y2={y1}
            >
              <title>{`${i === 0 ? "this hour" : `${i} h ago`}: ${ada(amount)} ada`}</title>
            </line>
          );
        })}
        {[0, 6, 12, 18].map((h) => {
          const [x, y] = polar(R_TRACK + 22, -90 - h * step);
          return (
            <text key={h} className="ring__hour" x={x} y={y} textAnchor="middle" dominantBaseline="middle">
              {h === 0 ? "now" : `−${h} h`}
            </text>
          );
        })}
        <text className="ring__figure" x={C} y={C - 4} textAnchor="middle">
          {ada(total, 0)}
        </text>
        <text className="ring__unit" x={C} y={C + 30} textAnchor="middle">
          ada of {ada(cap, 0)}
        </text>
      </svg>
      <figcaption id="ring-caption" className="ring__caption">
        <span className="readout">{ada(left)} ada</span> left before the approver has to co-sign. Older hours fall off
        the dial as time passes.
      </figcaption>
    </figure>
  );
}
