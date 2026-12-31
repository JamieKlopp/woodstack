import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'

/**
 * Woodstack "Joyful Line" (v3) Stick-Figure System.
 * Ported directly from chars-v3.mjs:
 *  - Locked ±16° W-Joinery grid (tan 16° = 0.2867)
 *  - Uniform 13.5u stroke, flat-cut (butt) timber/joinery ends, bevel joints
 *  - Faceless detached circular head; Carbon human torso vs Coral-Rose ±16° signal-beam AI torso
 *  - Shipped green (#15803D) only for shipped/approved accents; zero aviation cues
 *  - Honors prefers-reduced-motion via CSS rules in styles.css
 */

export type JoyfulRole = 'human' | 'agent'
export type JoyfulPose =
  | 'stand'
  | 'stepIn'
  | 'point'
  | 'juggle'
  | 'carry'
  | 'halt'
  | 'approve'
  | 'celebrate'
  | 'highFive'
  | 'splits'

type Pt = [number, number]

interface PoseSpec {
  head: Pt
  sh: Pt
  hip: Pt
  lArm: Pt[]
  rArm: Pt[]
  lLeg: Pt[]
  rLeg: Pt[]
  lean: 1 | -1
  ticks: null | 'step' | 'point' | 'juggle' | 'carry' | 'halt' | 'approve' | 'celebrate' | 'highFive'
}

const INK = 'var(--jl-ink, var(--ink, #111318))'
const ACCENT = 'var(--jl-accent, var(--ws-accent, #F43F5E))'
const SLATE = 'var(--jl-muted, var(--ink-soft, #475569))'
const PAPER = 'var(--jl-card, var(--card, #FFFFFF))'
const ACCENT_TINT = 'var(--jl-accent-tint, #FFF1F3)'
const GREEN = '#15803D'
const GREEN_BG = '#DCFCE7'

const POSES: Record<JoyfulPose, PoseSpec> = {
  stand: {
    head: [0, -144],
    sh: [0, -116],
    hip: [0, -58],
    lArm: [[0, -108], [-27, -89], [-22, -62]],
    rArm: [[0, -108], [28, -89], [35, -64]],
    lLeg: [[-3, -64], [-15, -30], [-19, 0]],
    rLeg: [[3, -64], [15, -30], [19, 0]],
    lean: 1,
    ticks: null,
  },
  stepIn: {
    head: [10, -142],
    sh: [6, -114],
    hip: [-2, -57],
    lArm: [[4, -106], [-24, -90], [-42, -74]],
    rArm: [[6, -106], [35, -96], [56, -104]],
    lLeg: [[-4, -63], [-24, -30], [-40, -2]],
    rLeg: [[2, -63], [24, -31], [30, 0]],
    lean: 1,
    ticks: 'step',
  },
  point: {
    head: [8, -144],
    sh: [5, -116],
    hip: [0, -58],
    lArm: [[3, -108], [-24, -92], [-18, -68]],
    rArm: [[6, -108], [38, -118], [64, -125]],
    lLeg: [[-3, -64], [-18, -30], [-24, 0]],
    rLeg: [[3, -64], [19, -30], [25, 0]],
    lean: 1,
    ticks: 'point',
  },
  juggle: {
    head: [2, -138],
    sh: [0, -110],
    hip: [-2, -54],
    lArm: [[-2, -103], [-33, -118], [-44, -142]],
    rArm: [[2, -103], [33, -122], [46, -146]],
    lLeg: [[-4, -60], [-24, -30], [-28, 0]],
    rLeg: [[2, -60], [22, -28], [26, 0]],
    lean: 1,
    ticks: 'juggle',
  },
  carry: {
    head: [14, -136],
    sh: [9, -108],
    hip: [-4, -54],
    lArm: [[6, -101], [26, -108], [46, -122]],
    rArm: [[10, -100], [38, -96], [54, -110]],
    lLeg: [[-6, -60], [-28, -32], [-44, -8]],
    rLeg: [[0, -60], [24, -34], [36, 0]],
    lean: 1,
    ticks: 'carry',
  },
  halt: {
    head: [-8, -136],
    sh: [-10, -108],
    hip: [4, -54],
    lArm: [[-8, -101], [22, -104], [44, -110]],
    rArm: [[-10, -101], [-38, -92], [-46, -74]],
    lLeg: [[1, -60], [-14, -26], [-22, 0]],
    rLeg: [[7, -60], [28, -28], [36, 0]],
    lean: -1,
    ticks: 'halt',
  },
  approve: {
    head: [14, -140],
    sh: [9, -112],
    hip: [-2, -56],
    lArm: [[6, -104], [-22, -88], [-32, -66]],
    rArm: [[10, -104], [42, -110], [66, -116]],
    lLeg: [[-4, -62], [-24, -28], [-32, 0]],
    rLeg: [[2, -62], [22, -28], [28, 0]],
    lean: 1,
    ticks: 'approve',
  },
  celebrate: {
    head: [0, -162],
    sh: [0, -134],
    hip: [0, -78],
    lArm: [[-2, -126], [-34, -152], [-48, -174]],
    rArm: [[2, -126], [34, -152], [48, -174]],
    lLeg: [[-3, -84], [-26, -54], [-36, -28]],
    rLeg: [[3, -84], [26, -54], [36, -28]],
    lean: 1,
    ticks: 'celebrate',
  },
  highFive: {
    head: [8, -152],
    sh: [4, -124],
    hip: [-2, -68],
    lArm: [[2, -116], [-28, -106], [-38, -86]],
    rArm: [[6, -116], [30, -146], [42, -170]],
    lLeg: [[-4, -74], [-24, -40], [-30, -12]],
    rLeg: [[2, -74], [18, -38], [22, -6]],
    lean: 1,
    ticks: 'highFive',
  },
  splits: {
    head: [0, -100],
    sh: [0, -72],
    hip: [0, -14],
    lArm: [[-2, -64], [-23, -89], [-36, -112]],
    rArm: [[2, -64], [23, -89], [36, -112]],
    lLeg: [[-3, -20], [-35, -8], [-68, -7]],
    rLeg: [[3, -20], [35, -8], [68, -7]],
    lean: 1,
    ticks: 'celebrate',
  },
}

function limbPath(pts: Pt[]): string {
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`).join(' ')
}

function torsoPoints(role: JoyfulRole, sx: number, sy: number, hx: number, hy: number, lean: number): string {
  const dx = hx - sx
  const dy = hy - sy
  const len = Math.hypot(dx, dy) || 1
  const px = -dy / len
  const py = dx / len
  if (role === 'human') {
    const topHalf = 14.5
    const botHalf = 11
    const pts: Pt[] = [
      [+(sx - px * topHalf).toFixed(1), +(sy - py * topHalf).toFixed(1)],
      [+(sx + px * topHalf).toFixed(1), +(sy + py * topHalf).toFixed(1)],
      [+(hx + px * botHalf).toFixed(1), +(hy + py * botHalf).toFixed(1)],
      [+(hx - px * botHalf).toFixed(1), +(hy - py * botHalf).toFixed(1)],
    ]
    return pts.map((p) => `${p[0]},${p[1]}`).join(' ')
  }
  // Coral-Rose ±16° signal-beam parallelogram, slanted rigidly in body-local space so 360° flips keep true thickness
  const halfW = 12
  const shear = 8 * lean
  const pts: Pt[] = [
    [+(sx - px * (halfW + shear)).toFixed(1), +(sy - py * (halfW + shear)).toFixed(1)],
    [+(sx + px * (halfW - shear)).toFixed(1), +(sy + py * (halfW - shear)).toFixed(1)],
    [+(hx + px * (halfW + shear)).toFixed(1), +(hy + py * (halfW + shear)).toFixed(1)],
    [+(hx - px * (halfW - shear)).toFixed(1), +(hy - py * (halfW - shear)).toFixed(1)],
  ]
  return pts.map((p) => `${p[0]},${p[1]}`).join(' ')
}

export function TickBurst({
  cx,
  cy,
  radius = 22,
  len = 13,
  count = 5,
  startDeg = -74,
  endDeg = 74,
  color = ACCENT,
  width = 4.2,
  className,
}: {
  cx: number
  cy: number
  radius?: number
  len?: number
  count?: number
  startDeg?: number
  endDeg?: number
  color?: string
  width?: number
  className?: string
}) {
  const lines = []
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0.5 : i / (count - 1)
    const deg = startDeg + t * (endDeg - startDeg)
    const rad = (deg * Math.PI) / 180
    lines.push({
      x1: +(cx + Math.cos(rad) * radius).toFixed(1),
      y1: +(cy + Math.sin(rad) * radius).toFixed(1),
      x2: +(cx + Math.cos(rad) * (radius + len)).toFixed(1),
      y2: +(cy + Math.sin(rad) * (radius + len)).toFixed(1),
    })
  }
  return (
    <g className={className ? `ws-ticks ${className}` : 'ws-ticks'}>
      {lines.map((l, idx) => (
        <line
          key={idx}
          x1={l.x1}
          y1={l.y1}
          x2={l.x2}
          y2={l.y2}
          stroke={color}
          strokeWidth={width}
          strokeLinecap="butt"
        />
      ))}
    </g>
  )
}

function SpeedTicks({
  x,
  y,
  dir = -1,
  count = 3,
  len = 16,
  gap = 10,
  color = INK,
  width = 3.8,
}: {
  x: number
  y: number
  dir?: -1 | 1
  count?: number
  len?: number
  gap?: number
  color?: string
  width?: number
}) {
  const lines = []
  for (let i = 0; i < count; i++) {
    const l = len - i * 3
    const oy = (i - (count - 1) / 2) * gap
    const ox = i * 3 * dir
    const x1 = +(x + ox).toFixed(1)
    const y1 = +(y + oy).toFixed(1)
    const x2 = +(x1 + l * dir).toFixed(1)
    const y2 = +(y1 - l * 0.2867 * dir).toFixed(1)
    lines.push({ x1, y1, x2, y2 })
  }
  return (
    <g className="ws-speed">
      {lines.map((l, idx) => (
        <line
          key={idx}
          x1={l.x1}
          y1={l.y1}
          x2={l.x2}
          y2={l.y2}
          stroke={color}
          strokeWidth={width}
          strokeLinecap="butt"
        />
      ))}
    </g>
  )
}

export function QuestionSpark({
  x,
  y,
  scale = 1,
  showNote = true,
  note = 'asking first.',
}: {
  x: number
  y: number
  scale?: number
  showNote?: boolean
  note?: string
}) {
  return (
    <g transform={`translate(${x},${y}) scale(${scale})`}>
      <g className="jl-spark-pop">
        <TickBurst cx={0} cy={-14} radius={26} len={10} count={5} startDeg={-148} endDeg={-32} color={ACCENT} width={3.6} />
        <path
          d="M-11,-24 L-7,-33 L7,-33 L12,-24 L10,-15 L0,-9 L0,-3"
          fill="none"
          stroke={ACCENT}
          strokeWidth={6.5}
          strokeLinecap="butt"
          strokeLinejoin="miter"
          strokeMiterlimit={3}
        />
        <rect x={-3.6} y={3} width={7.2} height={7.2} fill={ACCENT} transform="skewX(-16)" />
        {showNote && (
          <text
            x={22}
            y={-10}
            fontFamily="var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)"
            fontSize={12}
            fontWeight={600}
            fill={SLATE}
            letterSpacing="-0.01em"
          >
            {note}
          </text>
        )}
      </g>
    </g>
  )
}

export function MiniCardSvg({
  x,
  y,
  w = 46,
  h = 30,
  rot = -16,
  accent = false,
  done = false,
  className,
}: {
  x: number
  y: number
  w?: number
  h?: number
  rot?: number
  accent?: boolean
  done?: boolean
  className?: string
}) {
  const stroke = done ? GREEN : accent ? ACCENT : INK
  const fill = done ? GREEN_BG : accent ? ACCENT_TINT : PAPER
  const bar = done ? GREEN : accent ? ACCENT : INK
  return (
    <g transform={`translate(${x},${y}) rotate(${rot})`}>
      <g className={className}>
        <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={3} fill={fill} stroke={stroke} strokeWidth={3.2} />
        <line x1={-w / 2 + 7} y1={-h / 2 + 10} x2={w / 2 - 9} y2={-h / 2 + 10} stroke={bar} strokeWidth={3.2} strokeLinecap="butt" />
        <line x1={-w / 2 + 7} y1={-h / 2 + 19} x2={w / 2 - 17} y2={-h / 2 + 19} stroke={SLATE} strokeWidth={2.4} strokeLinecap="butt" opacity={0.65} />
      </g>
    </g>
  )
}

export function JoyfulFigureSvg({
  role = 'human',
  pose = 'stand',
  facing = 1,
  scale = 1,
  showTicks = true,
  crown = true,
  shadow = true,
  x = 0,
  y = 0,
  className,
}: {
  role?: JoyfulRole
  pose?: JoyfulPose
  facing?: 1 | -1
  scale?: number
  showTicks?: boolean
  crown?: boolean
  shadow?: boolean
  x?: number
  y?: number
  className?: string
}) {
  const p = POSES[pose]
  const s = role === 'agent' ? scale * 0.94 : scale
  const headR = role === 'agent' ? 15 : 16
  const limbW = 13.5
  const shW = pose === 'celebrate' ? 26 : pose === 'highFive' ? 28 : 34
  const shOp = pose === 'celebrate' ? 0.08 : 0.13
  const armOriginStyle = (pt: Pt): CSSProperties => ({ transformOrigin: `${pt[0]}px ${pt[1]}px` })

  return (
    <g transform={`translate(${x},${y})`}>
      <g className={className}>
        <g transform={`scale(${s * facing}, ${s})`}>
          {shadow && <ellipse cx={0} cy={3} rx={shW} ry={4.5} fill={INK} opacity={shOp} />}
          <g className="jl-figure-body">
          {showTicks && p.ticks === 'step' && (
            <SpeedTicks x={-46} y={-24} dir={-1} count={3} len={14} gap={9} color={INK} width={3.4} />
          )}
          {showTicks && p.ticks === 'point' && (
            <TickBurst cx={68} cy={-126} radius={8} len={9} count={3} startDeg={-48} endDeg={16} color={ACCENT} width={3.6} />
          )}
          {showTicks && p.ticks === 'juggle' && (
            <TickBurst cx={0} cy={-158} radius={38} len={11} count={5} startDeg={-148} endDeg={-32} color={ACCENT} width={3.6} />
          )}
          {showTicks && p.ticks === 'carry' && (
            <SpeedTicks x={-36} y={-68} dir={-1} count={3} len={18} gap={11} color={ACCENT} width={3.8} />
          )}
          {showTicks && p.ticks === 'halt' && (
            <g className="ws-skid">
              <line x1={40} y1={-2} x2={54} y2={-6} stroke={ACCENT} strokeWidth={3.8} strokeLinecap="butt" />
              <line x1={44} y1={-11} x2={58} y2={-18} stroke={ACCENT} strokeWidth={3.6} strokeLinecap="butt" />
              <line x1={36} y1={2} x2={52} y2={2} stroke={INK} strokeWidth={3.2} strokeLinecap="butt" opacity={0.5} />
            </g>
          )}
          {showTicks && p.ticks === 'approve' && (
            <TickBurst cx={70} cy={-116} radius={10} len={11} count={5} startDeg={-74} endDeg={74} color={ACCENT} width={3.8} />
          )}
          {showTicks && p.ticks === 'celebrate' && (
            <>
              <TickBurst cx={0} cy={-164} radius={34} len={13} count={7} startDeg={-164} endDeg={-16} color={ACCENT} width={4} className="jl-burst" />
              <TickBurst cx={-36} cy={-24} radius={8} len={9} count={3} startDeg={110} endDeg={170} color={INK} width={3.4} />
              <TickBurst cx={36} cy={-24} radius={8} len={9} count={3} startDeg={10} endDeg={70} color={INK} width={3.4} />
            </>
          )}
          {showTicks && p.ticks === 'highFive' && (
            <TickBurst cx={44} cy={-172} radius={10} len={10} count={3} startDeg={-110} endDeg={-20} color={ACCENT} width={3.8} className="jl-burst" />
          )}

          <path d={limbPath(p.lLeg)} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
          <path d={limbPath(p.rLeg)} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
          <g className="jl-arm-l" style={armOriginStyle(p.lArm[0])}>
            <path d={limbPath(p.lArm)} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
          </g>
          <g className="jl-arm-r" style={armOriginStyle(p.rArm[0])}>
            <path d={limbPath(p.rArm)} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
          </g>
          <polygon points={torsoPoints(role, p.sh[0], p.sh[1], p.hip[0], p.hip[1], p.lean)} fill={role === 'human' ? INK : ACCENT} />
          <circle cx={p.head[0]} cy={p.head[1]} r={headR} fill={INK} />
          {role === 'agent' && crown && pose !== 'celebrate' && pose !== 'halt' && (
            <TickBurst cx={p.head[0]} cy={p.head[1]} radius={headR + 5} len={7.5} count={3} startDeg={-122} endDeg={-58} color={ACCENT} width={3.4} />
          )}
        </g>
        </g>
      </g>
    </g>
  )
}

/** Human + AI Teammate high-five celebration (AI Teammate Joined / Welcome). */
export function JoyfulHighFiveScene({
  height = 88,
  onDark = false,
  className = '',
}: {
  height?: number
  onDark?: boolean
  className?: string
}) {
  return (
    <svg
      className={`jl-scene jl-scene-highfive${onDark ? ' jl-on-dark' : ''}${className ? ` ${className}` : ''}`}
      viewBox="0 0 260 212"
      height={height}
      aria-hidden="true"
      focusable="false"
    >
      <line x1={20} y1={198} x2={240} y2={198} stroke={INK} strokeWidth={1.5} opacity={0.18} />
      <JoyfulFigureSvg role="human" pose="highFive" facing={1} scale={0.9} x={88} y={194} showTicks={false} className="jl-anim-hf-left" />
      <JoyfulFigureSvg role="agent" pose="highFive" facing={-1} scale={0.9} x={170} y={194} showTicks={false} crown className="jl-anim-hf-right" />
      <TickBurst cx={129} cy={38} radius={10} len={13} count={7} startDeg={-165} endDeg={-15} color={ACCENT} width={4} className="jl-anim-burst" />
    </svg>
  )
}

/** Iconic Beat 5: AI agent halting politely at the Coral-Rose Approval Gate ("asking first."). */
export function JoyfulGateHaltScene({
  pendingCount,
  height = 104,
}: {
  pendingCount: number
  height?: number
}) {
  return (
    <div className="jl-banner-scene">
      <svg className="jl-scene jl-scene-halt" viewBox="0 0 360 225" height={height} aria-hidden="true" focusable="false">
        <line x1={16} y1={210} x2={344} y2={210} stroke={INK} strokeWidth={1.5} opacity={0.16} />
        <line x1={264} y1={34} x2={264} y2={210} stroke={ACCENT} strokeWidth={2.5} strokeDasharray="6 6" opacity={0.75} />
        <g transform="translate(264, 24) skewX(-16)">
          <rect x={-52} y={-11} width={104} height={22} rx={3} fill={ACCENT} />
          <text
            x={0}
            y={4}
            textAnchor="middle"
            fill="#FFFFFF"
            fontSize={9.5}
            fontWeight={700}
            fontFamily="var(--sans, Inter, system-ui, sans-serif)"
            letterSpacing="0.06em"
            transform="skewX(16)"
          >
            APPROVAL GATE
          </text>
        </g>
        <JoyfulFigureSvg role="agent" pose="halt" facing={1} scale={0.92} x={144} y={206} className="jl-anim-halt" />
        <MiniCardSvg x={208} y={108} w={46} h={30} rot={-12} accent className="jl-anim-card-bob" />
        <QuestionSpark x={136} y={56} scale={0.85} showNote note="asking first." />
      </svg>
      <div className="jl-banner-copy">
        <strong>
          {pendingCount === 1
            ? '1 AI update paused at the Approval Gate'
            : `${pendingCount} AI updates paused at the Approval Gate`}
        </strong>
        <span className="muted">Review the before &amp; after diff below, then approve or reject in one click.</span>
      </div>
    </div>
  )
}

/** Beat 6/7: Human taps Approved ✓ and AI agent celebrates Shipped! */
export function JoyfulApprovedScene({
  headline = 'Approved & shipped!',
  sub = 'Your board is updated and the agent is back in flow.',
  height = 96,
}: {
  headline?: string
  sub?: string
  height?: number
}) {
  return (
    <div className="jl-banner-scene jl-banner-approved">
      <svg className="jl-scene jl-scene-approved" viewBox="0 0 360 220" height={height} aria-hidden="true" focusable="false">
        <line x1={16} y1={206} x2={344} y2={206} stroke={INK} strokeWidth={1.5} opacity={0.16} />
        <JoyfulFigureSvg role="human" pose="approve" facing={1} scale={0.9} x={92} y={202} showTicks={false} />
        <g transform="translate(184, 96) skewX(-16)">
          <g className="jl-anim-burst">
            <rect x={-46} y={-14} width={92} height={28} rx={4} fill={GREEN} />
            <text
              x={0}
              y={5}
              textAnchor="middle"
              fill="#FFFFFF"
              fontSize={12}
              fontWeight={700}
              fontFamily="var(--sans, Inter, system-ui, sans-serif)"
              transform="skewX(16)"
            >
              Approved ✓
            </text>
          </g>
        </g>
        <JoyfulFigureSvg role="agent" pose="celebrate" facing={1} scale={0.86} x={282} y={202} className="jl-anim-leap" />
        <MiniCardSvg x={324} y={84} w={42} h={28} rot={14} done className="jl-anim-card-bob" />
      </svg>
      <div className="jl-banner-copy">
        <strong>{headline}</strong>
        <span className="muted">{sub}</span>
      </div>
    </div>
  )
}

/* ---------- Articulated Gymnast, Walker, Runner & Dancer FK Engine ---------- */

function polarPt(deg: number, len: number): Pt {
  const r = (deg * Math.PI) / 180
  return [Math.sin(r) * len, -Math.cos(r) * len]
}

function addPt(a: Pt, b: Pt): Pt {
  return [+(a[0] + b[0]).toFixed(1), +(a[1] + b[1]).toFixed(1)]
}

function lerpNum(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function lerpLimb(a: [number, number], b: [number, number], t: number): [number, number] {
  return [lerpNum(a[0], b[0], t), lerpNum(a[1], b[1], t)]
}

function lerpAngleDeg(a: number, b: number, t: number): number {
  const diff = ((((b - a) % 360) + 540) % 360) - 180
  return a + diff * t
}

function lerpLimbShortest(a: [number, number], b: [number, number], t: number): [number, number] {
  return [lerpAngleDeg(a[0], b[0], t), lerpAngleDeg(a[1], b[1], t)]
}

type SegmentEase = 'inOut' | 'in' | 'out' | 'linear'

function applyEase(t: number, ease: SegmentEase = 'inOut'): number {
  const c = Math.max(0, Math.min(1, t))
  if (ease === 'linear') return c
  if (ease === 'in') return c * c * (0.4 + 0.6 * c) // strong explosive acceleration
  if (ease === 'out') {
    const inv = 1 - c
    return 1 - inv * inv * (0.4 + 0.6 * inv) // fast initial impulse + hang time at apex
  }
  return c * c * (3 - 2 * c)
}

interface GymnastFrame {
  t: number
  relX: number
  hipY: number
  torsoDeg: number
  archDeg?: number   // + = deep gymnast C-arch backward; - = hollow abdominal snap-down
  headTilt?: number  // + = chin tucked; - = head tilted back spotting the mat
  lArm: [number, number]
  rArm: [number, number]
  lLeg: [number, number]
  rLeg: [number, number]
  stretch?: number
  lean?: number
  ease?: SegmentEase // curve applied FROM this keyframe TO the next keyframe
}

interface SampledGymnast {
  relX: number
  hipY: number
  torsoDeg: number
  archDeg: number
  headTilt: number
  lArm: [number, number]
  rArm: [number, number]
  lLeg: [number, number]
  rLeg: [number, number]
  stretch: number
  lean: number
}

function sampleGymnastTrack(frames: GymnastFrame[], uRaw: number): SampledGymnast {
  const u = Math.max(0, Math.min(1, uRaw))
  let idx = 0
  while (idx < frames.length - 2 && frames[idx + 1].t < u) idx++
  const a = frames[idx]
  const b = frames[idx + 1]
  const span = Math.max(0.0001, b.t - a.t)
  const raw = Math.max(0, Math.min(1, (u - a.t) / span))
  const e = applyEase(raw, a.ease ?? 'inOut')
  return {
    relX: lerpNum(a.relX, b.relX, e),
    hipY: lerpNum(a.hipY, b.hipY, e),
    torsoDeg: lerpNum(a.torsoDeg, b.torsoDeg, e),
    archDeg: lerpNum(a.archDeg ?? 0, b.archDeg ?? 0, e),
    headTilt: lerpNum(a.headTilt ?? 0, b.headTilt ?? 0, e),
    lArm: lerpLimb(a.lArm, b.lArm, e),
    rArm: lerpLimb(a.rArm, b.rArm, e),
    lLeg: lerpLimb(a.lLeg, b.lLeg, e),
    rLeg: lerpLimb(a.rLeg, b.rLeg, e),
    stretch: lerpNum(a.stretch ?? 0, b.stretch ?? 0, e),
    lean: lerpNum(a.lean ?? 1, b.lean ?? 1, e),
  }
}

function makeStandFrame(relX: number): SampledGymnast {
  return {
    relX,
    hipY: -58,
    torsoDeg: 0,
    archDeg: 0,
    headTilt: 0,
    lArm: [-136, -158],
    rArm: [136, 158],
    lLeg: [194, 184],
    rLeg: [166, 176],
    stretch: 0,
    lean: 1,
  }
}

function blendGymnastFrames(a: SampledGymnast, b: SampledGymnast, uRaw: number): SampledGymnast {
  const e = applyEase(uRaw, 'inOut')
  return {
    relX: lerpNum(a.relX, b.relX, e),
    hipY: lerpNum(a.hipY, b.hipY, e),
    torsoDeg: lerpAngleDeg(a.torsoDeg, b.torsoDeg, e),
    archDeg: lerpNum(a.archDeg, b.archDeg, e),
    headTilt: lerpNum(a.headTilt, b.headTilt, e),
    lArm: lerpLimbShortest(a.lArm, b.lArm, e),
    rArm: lerpLimbShortest(a.rArm, b.rArm, e),
    lLeg: lerpLimbShortest(a.lLeg, b.lLeg, e),
    rLeg: lerpLimbShortest(a.rLeg, b.rLeg, e),
    stretch: lerpNum(a.stretch, b.stretch, e),
    lean: lerpNum(a.lean, b.lean, e),
  }
}

function sampleWalkCycle(relX: number, phaseRaw: number): SampledGymnast {
  const rad = phaseRaw * Math.PI * 2
  const s = Math.sin(rad)
  const c = Math.cos(rad)
  // Negative offset = forward leg/arm (towards facing); positive = trailing back
  const lThigh = 180 - s * 22
  const lShin = lThigh + (c > 0 ? c * 18 : 6)
  const rThigh = 180 + s * 22
  const rShin = rThigh + (c < 0 ? -c * 18 : 6)

  // Arms swing opposite legs (in local -180..+180 around down = 180)
  const lUpper = 180 + s * 24
  const lFore = lUpper - 14
  const rUpper = 180 - s * 24
  const rFore = rUpper - 14

  return {
    relX,
    hipY: -58 - Math.abs(s) * 2.5,
    torsoDeg: 5 + Math.sin(rad * 2) * 1.5,
    archDeg: Math.sin(rad * 2) * 2,
    headTilt: -2 + Math.cos(rad * 2) * 2,
    lArm: [lUpper, lFore],
    rArm: [rUpper, rFore],
    lLeg: [lThigh, lShin],
    rLeg: [rThigh, rShin],
    stretch: 0,
    lean: 1,
  }
}

function sampleRunCycle(relX: number, phaseRaw: number): SampledGymnast {
  const rad = phaseRaw * Math.PI * 2
  const s = Math.sin(rad)
  const c = Math.cos(rad)
  const lThigh = 180 - s * 42
  const lShin = lThigh + (s > 0 ? 46 : 30 + Math.max(0, -c) * 28)
  const rThigh = 180 + s * 42
  const rShin = rThigh + (s < 0 ? 46 : 30 + Math.max(0, c) * 28)

  const lUpper = 180 + s * 44
  const lFore = lUpper - 68
  const rUpper = 180 - s * 44
  const rFore = rUpper - 68

  return {
    relX,
    hipY: -53 - Math.abs(s) * 9,
    torsoDeg: 18 + Math.sin(rad * 2) * 3,
    archDeg: -7,
    headTilt: -10,
    lArm: [lUpper, lFore],
    rArm: [rUpper, rFore],
    lLeg: [lThigh, lShin],
    rLeg: [rThigh, rShin],
    stretch: 0,
    lean: 1,
  }
}

export type WalkerDanceStyle = 'groove' | 'shuffle' | 'robot'

function sampleDanceCycle(style: WalkerDanceStyle, relX: number, phaseRaw: number): SampledGymnast {
  const p = ((phaseRaw % 1) + 1) % 1
  const rad = p * Math.PI * 2

  if (style === 'shuffle') {
    const kL = Math.max(0, Math.sin(rad))
    const kR = Math.max(0, -Math.sin(rad))
    const sway = Math.cos(rad)
    return {
      relX: relX + sway * 6,
      hipY: -53 - Math.abs(Math.sin(rad * 2)) * 7,
      torsoDeg: sway * 10,
      archDeg: 6,
      headTilt: Math.sin(rad * 2) * 8,
      lArm: [-96 + sway * 34, -52 + sway * 24],
      rArm: [96 + sway * 34, 52 + sway * 24],
      lLeg: [188 - kL * 48, 184 - kL * 44],
      rLeg: [172 - kR * 48, 176 - kR * 44],
      stretch: 0,
      lean: 1,
    }
  }

  if (style === 'robot') {
    const beat = p * 4
    const step = Math.floor(beat)
    const next = (step + 1) % 4
    const frac = applyEase(Math.min(1, (beat - step) / 0.35), 'inOut')
    const poses: SampledGymnast[] = [
      { relX, hipY: -56, torsoDeg: 0, archDeg: 0, headTilt: -8, lArm: [-90, -10], rArm: [90, 170], lLeg: [196, 184], rLeg: [164, 176], stretch: 0, lean: 1 },
      { relX, hipY: -51, torsoDeg: 10, archDeg: -6, headTilt: 8, lArm: [-90, -170], rArm: [90, 10], lLeg: [204, 188], rLeg: [152, 168], stretch: 0, lean: 1 },
      { relX, hipY: -58, torsoDeg: -8, archDeg: 6, headTilt: -6, lArm: [-125, -45], rArm: [45, 130], lLeg: [198, 186], rLeg: [162, 174], stretch: 0, lean: 1 },
      { relX, hipY: -52, torsoDeg: 6, archDeg: -4, headTilt: 6, lArm: [-45, -130], rArm: [125, 45], lLeg: [206, 184], rLeg: [154, 176], stretch: 0, lean: 1 },
    ]
    return blendGymnastFrames(poses[step], poses[next], frac)
  }

  // 'groove': rhythmic roof-raise bounce
  const b = Math.sin(rad * 2)
  const s = Math.sin(rad)
  return {
    relX,
    hipY: -53 - Math.abs(b) * 8,
    torsoDeg: s * 10,
    archDeg: -b * 8,
    headTilt: -s * 8,
    lArm: [-46 + b * 24, -18 + b * 36],
    rArm: [46 - b * 24, 18 - b * 36],
    lLeg: [202 + s * 8, 190],
    rLeg: [158 + s * 8, 170],
    stretch: 0,
    lean: 1,
  }
}

function flipFrameAt(
  flipIdx: number,
  startX: number,
  endX: number,
  u: number,
): SampledGymnast {
  const baseRot = -360 * flipIdx
  const archBoost = Math.min(7, flipIdx * 2.5)
  const hipBoost = Math.min(8, flipIdx * 3)
  const frames: GymnastFrame[] = [
    flipIdx === 0
      ? {
          t: 0,
          relX: startX,
          hipY: -47,
          torsoDeg: 34,
          archDeg: -12,
          headTilt: -10,
          lArm: [218, 232],
          rArm: [210, 224],
          lLeg: [104, 168],
          rLeg: [94, 160],
          stretch: 0,
          ease: 'in',
        }
      : {
          t: 0,
          relX: startX,
          hipY: -50,
          torsoDeg: baseRot + 22,
          archDeg: 14,
          headTilt: -14,
          lArm: [60, 30],
          rArm: [54, 24],
          lLeg: [116, 170],
          rLeg: [108, 162],
          stretch: 0,
          ease: 'in',
        },
    {
      t: 0.22,
      relX: lerpNum(startX, endX, 0.24),
      hipY: -74 - hipBoost * 0.4,
      torsoDeg: baseRot - 28,
      archDeg: 34 + archBoost * 0.4,
      headTilt: -20,
      lArm: [60, 34],
      rArm: [54, 28],
      lLeg: [176, 182],
      rLeg: [168, 174],
      stretch: 0,
      ease: 'linear',
    },
    {
      t: 0.48,
      relX: lerpNum(startX, endX, 0.56),
      hipY: -116 - hipBoost,
      torsoDeg: baseRot - 102,
      archDeg: 68 + archBoost,
      headTilt: -24,
      lArm: [-8, -12],
      rArm: [-16, -20],
      lLeg: [202, 216],
      rLeg: [190, 204],
      stretch: 0,
      ease: 'linear',
    },
    {
      t: 0.70,
      relX: lerpNum(startX, endX, 0.84),
      hipY: -111,
      torsoDeg: baseRot - 180,
      archDeg: 14,
      headTilt: -10,
      lArm: [5, 0],
      rArm: [-5, 0],
      lLeg: [168, 172],
      rLeg: [182, 186],
      stretch: 0,
      ease: 'in',
    },
    {
      t: 1,
      relX: endX,
      hipY: -50,
      torsoDeg: baseRot - 338,
      archDeg: 14,
      headTilt: -14,
      lArm: [60, 30],
      rArm: [54, 24],
      lLeg: [116, 170],
      rLeg: [108, 162],
      stretch: 0,
    },
  ]
  return sampleGymnastTrack(frames, u)
}

function finaleSplitsFrame(
  curX: number,
  endX: number,
  flipsCount: number,
  holdMs: number,
  elapsedMs: number,
): { frame: SampledGymnast; stage: 'leap' | 'hold' | 'rise' | 'done' } {
  const baseRot = -360 * flipsCount
  const leapMs = 360
  const riseMs = 380

  if (elapsedMs < leapMs) {
    const frames: GymnastFrame[] = [
      { t: 0, relX: curX, hipY: -50, torsoDeg: baseRot + 22, archDeg: 14, headTilt: -14, lArm: [60, 30], rArm: [54, 24], lLeg: [116, 170], rLeg: [108, 162], stretch: 0, ease: 'out' },
      { t: 0.48, relX: lerpNum(curX, endX, 0.65), hipY: -112, torsoDeg: baseRot, archDeg: 16, headTilt: -6, lArm: [-50, -40], rArm: [50, 40], lLeg: [246, 254], rLeg: [114, 106], stretch: 0.65, ease: 'in' },
      { t: 1, relX: endX, hipY: -13, torsoDeg: baseRot, archDeg: 0, headTilt: 4, lArm: [-64, -74], rArm: [64, 74], lLeg: [250, 267], rLeg: [110, 93], stretch: 1 },
    ]
    return { frame: sampleGymnastTrack(frames, elapsedMs / leapMs), stage: 'leap' }
  }

  if (elapsedMs < leapMs + holdMs) {
    const u = (elapsedMs - leapMs) / Math.max(1, holdMs)
    const frames: GymnastFrame[] = [
      { t: 0, relX: endX, hipY: -13, torsoDeg: baseRot, archDeg: 0, headTilt: 4, lArm: [-64, -74], rArm: [64, 74], lLeg: [250, 267], rLeg: [110, 93], stretch: 1, ease: 'out' },
      { t: 0.25, relX: endX, hipY: -14, torsoDeg: baseRot, archDeg: 0, headTilt: -2, lArm: [-34, -22], rArm: [34, 22], lLeg: [250, 267], rLeg: [110, 93], stretch: 1, ease: 'inOut' },
      { t: 1, relX: endX, hipY: -14, torsoDeg: baseRot, archDeg: 0, headTilt: 0, lArm: [-40, -28], rArm: [40, 28], lLeg: [250, 267], rLeg: [110, 93], stretch: 1 },
    ]
    return { frame: sampleGymnastTrack(frames, u), stage: 'hold' }
  }

  if (elapsedMs < leapMs + holdMs + riseMs) {
    const u = (elapsedMs - leapMs - holdMs) / riseMs
    const frames: GymnastFrame[] = [
      { t: 0, relX: endX, hipY: -14, torsoDeg: baseRot, archDeg: 0, headTilt: 0, lArm: [-40, -28], rArm: [40, 28], lLeg: [250, 267], rLeg: [110, 93], stretch: 1, ease: 'inOut' },
      { t: 0.52, relX: endX, hipY: -44, torsoDeg: baseRot, archDeg: -8, headTilt: 4, lArm: [-88, -110], rArm: [88, 110], lLeg: [212, 184], rLeg: [148, 176], stretch: 0.25, ease: 'out' },
      { t: 1, relX: endX, hipY: -58, torsoDeg: baseRot, archDeg: 0, headTilt: 0, lArm: [-136, -158], rArm: [136, 158], lLeg: [194, 184], rLeg: [166, 176], stretch: 0 },
    ]
    return { frame: sampleGymnastTrack(frames, u), stage: 'rise' }
  }

  return { frame: makeStandFrame(endX), stage: 'done' }
}

function finaleStickSaluteFrame(
  curX: number,
  endX: number,
  flipsCount: number,
  elapsedMs: number,
): { frame: SampledGymnast; saluting: boolean; done: boolean } {
  const baseRot = -360 * flipsCount
  const totalMs = 640
  if (elapsedMs >= totalMs) {
    return { frame: makeStandFrame(endX), saluting: false, done: true }
  }
  const u = elapsedMs / totalMs
  const frames: GymnastFrame[] = [
    { t: 0, relX: curX, hipY: -50, torsoDeg: baseRot + 22, archDeg: 14, headTilt: -14, lArm: [60, 30], rArm: [54, 24], lLeg: [116, 170], rLeg: [108, 162], stretch: 0, ease: 'out' },
    { t: 0.30, relX: endX, hipY: -48, torsoDeg: baseRot + 8, archDeg: -6, headTilt: 2, lArm: [-28, -16], rArm: [28, 16], lLeg: [162, 188], rLeg: [142, 174], stretch: 0, ease: 'inOut' },
    { t: 0.62, relX: endX, hipY: -58, torsoDeg: baseRot, archDeg: 4, headTilt: -4, lArm: [-36, -24], rArm: [36, 24], lLeg: [194, 184], rLeg: [166, 176], stretch: 0, ease: 'inOut' },
    { t: 1, relX: endX, hipY: -58, torsoDeg: baseRot, archDeg: 0, headTilt: 0, lArm: [-136, -158], rArm: [136, 158], lLeg: [194, 184], rLeg: [166, 176], stretch: 0 },
  ]
  return { frame: sampleGymnastTrack(frames, u), saluting: u >= 0.25 && u <= 0.78, done: false }
}

function sampleWalkBetween(fromX: number, toX: number, elapsedMs: number, durationMs: number): SampledGymnast {
  const dist = Math.abs(toX - fromX)
  if (dist < 1 || durationMs <= 0) return makeStandFrame(toX)
  const u = Math.max(0, Math.min(1, elapsedMs / durationMs))
  const e = applyEase(u, 'inOut')
  const curX = lerpNum(fromX, toX, e)
  const strides = Math.max(1, dist / 64)
  const walked = sampleWalkCycle(curX, (u * strides) % 1)
  if (u < 0.14) return blendGymnastFrames(makeStandFrame(curX), walked, u / 0.14)
  if (u > 0.86) return blendGymnastFrames(walked, makeStandFrame(curX), (u - 0.86) / 0.14)
  return walked
}

// Track previous pass outcomes so consecutive triggers deliver crisp variety
let prevRolledFlips = 0
let prevRolledSplits: boolean | null = null
let sameSplitsStreak = 0

function rollRandomHandspringPlan(maxFlips: number): { baseFlips: number; landInSplits: boolean } {
  const cap = Math.max(1, maxFlips)
  const pickBase = () => {
    if (cap === 1) return 1
    if (cap === 2) return Math.random() < 0.5 ? 1 : 2
    const r = Math.random()
    return r < 0.34 ? 1 : r < 0.72 ? 2 : 3
  }
  let baseFlips = pickBase()
  if (cap >= 2 && baseFlips === prevRolledFlips && Math.random() < 0.72) {
    baseFlips = pickBase()
  }
  prevRolledFlips = baseFlips

  let landInSplits = Math.random() < 0.56
  if (prevRolledSplits !== null && landInSplits === prevRolledSplits) {
    sameSplitsStreak++
    if (sameSplitsStreak >= 2) {
      landInSplits = !prevRolledSplits
      sameSplitsStreak = 0
    }
  } else {
    sameSplitsStreak = 0
  }
  prevRolledSplits = landInSplits
  return { baseFlips, landInSplits }
}

function flipTargetFromHover(heldMs: number, maxFlips: number): number {
  const desired =
    heldMs >= 2450
      ? 5
      : heldMs >= 1750
        ? 4
        : heldMs >= 1050
          ? 3
          : heldMs >= 480
            ? 2
            : 1
  return Math.min(Math.max(1, maxFlips), desired)
}

/**
 * Curved Coral-Rose ±16° signal-beam torso supporting deep C-arch lumbar extension and concave hollow flexion.
 * At archDeg === 0, collapses mathematically to an exact straight parallelogram matching chars-v3.mjs.
 */
function curvedTorsoPath(
  role: JoyfulRole,
  hip: Pt,
  mid: Pt,
  sh: Pt,
  lowerDeg: number,
  upperDeg: number,
  lean: number,
): string {
  const pTop = polarPt(upperDeg + 90, 1)
  const midDeg = (lowerDeg + upperDeg) / 2
  const pMid = polarPt(midDeg + 90, 1)
  const pBot = polarPt(lowerDeg + 90, 1)

  const halfTop = role === 'human' ? 14.5 : 12
  const halfMid = role === 'human' ? 12.7 : 12
  const halfBot = role === 'human' ? 11 : 12
  const shear = role === 'human' ? 0 : 8 * lean

  const shL: Pt = [+(sh[0] + pTop[0] * (shear - halfTop)).toFixed(1), +(sh[1] + pTop[1] * (shear - halfTop)).toFixed(1)]
  const shR: Pt = [+(sh[0] + pTop[0] * (shear + halfTop)).toFixed(1), +(sh[1] + pTop[1] * (shear + halfTop)).toFixed(1)]
  const midL: Pt = [+(mid[0] - pMid[0] * halfMid).toFixed(1), +(mid[1] - pMid[1] * halfMid).toFixed(1)]
  const midR: Pt = [+(mid[0] + pMid[0] * halfMid).toFixed(1), +(mid[1] + pMid[1] * halfMid).toFixed(1)]
  const hipL: Pt = [+(hip[0] + pBot[0] * (-shear - halfBot)).toFixed(1), +(hip[1] + pBot[1] * (-shear - halfBot)).toFixed(1)]
  const hipR: Pt = [+(hip[0] + pBot[0] * (-shear + halfBot)).toFixed(1), +(hip[1] + pBot[1] * (-shear + halfBot)).toFixed(1)]

  const ctrlL: Pt = [+(2 * midL[0] - 0.5 * (shL[0] + hipL[0])).toFixed(1), +(2 * midL[1] - 0.5 * (shL[1] + hipL[1])).toFixed(1)]
  const ctrlR: Pt = [+(2 * midR[0] - 0.5 * (shR[0] + hipR[0])).toFixed(1), +(2 * midR[1] - 0.5 * (shR[1] + hipR[1])).toFixed(1)]

  return `M${shL[0]},${shL[1]} L${shR[0]},${shR[1]} Q${ctrlR[0]},${ctrlR[1]} ${hipR[0]},${hipR[1]} L${hipL[0]},${hipL[1]} Q${ctrlL[0]},${ctrlL[1]} ${shL[0]},${shL[1]} Z`
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    const mql = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!mql) return
    const onChange = () => setReduced(mql.matches)
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [])
  return reduced
}

function JoyfulArticulatedSvg({
  frame,
  role = 'agent',
  scale = 0.72,
  x = 0,
  y = 0,
  facing = 1,
  showCrown = true,
  shadow = true,
  handSpark = false,
  splitsBurst = false,
  whipTicks = false,
  runTicks = false,
  danceTicks = false,
}: {
  frame: SampledGymnast
  role?: JoyfulRole
  scale?: number
  x?: number
  y?: number
  facing?: 1 | -1
  showCrown?: boolean
  shadow?: boolean
  handSpark?: boolean
  splitsBurst?: boolean
  whipTicks?: boolean
  runTicks?: boolean
  danceTicks?: boolean
}) {
  const s = role === 'agent' ? scale * 0.94 : scale
  const headR = role === 'agent' ? 15 : 16
  const limbW = 13.5

  const lowerDeg = frame.torsoDeg + frame.archDeg * 0.55
  const upperDeg = frame.torsoDeg - frame.archDeg * 0.65
  const neckDeg = upperDeg + frame.headTilt

  const hip: Pt = [frame.relX, frame.hipY]
  const mid = addPt(hip, polarPt(lowerDeg, 29))
  const sh = addPt(mid, polarPt(upperDeg, 29))
  const head = addPt(sh, polarPt(neckDeg, 28))

  const shRoot = addPt(mid, polarPt(upperDeg, 21))
  const hipRoot = addPt(hip, polarPt(lowerDeg, 6))

  const lArmRoot = addPt(shRoot, polarPt(upperDeg - 90, 2))
  const rArmRoot = addPt(shRoot, polarPt(upperDeg + 90, 2))
  const lLegRoot = addPt(hipRoot, polarPt(lowerDeg - 90, 3))
  const rLegRoot = addPt(hipRoot, polarPt(lowerDeg + 90, 3))

  const uArmLen = 28
  const lArmLen = 27
  const thighLen = lerpNum(29, 34, frame.stretch)
  const shinLen = lerpNum(28, 33, frame.stretch)

  const lElbow = addPt(lArmRoot, polarPt(upperDeg + frame.lArm[0], uArmLen))
  const lWrist = addPt(lElbow, polarPt(upperDeg + frame.lArm[1], lArmLen))
  const rElbow = addPt(rArmRoot, polarPt(upperDeg + frame.rArm[0], uArmLen))
  const rWrist = addPt(rElbow, polarPt(upperDeg + frame.rArm[1], lArmLen))

  const lKnee = addPt(lLegRoot, polarPt(lowerDeg + frame.lLeg[0], thighLen))
  const lAnkle = addPt(lKnee, polarPt(lowerDeg + frame.lLeg[1], shinLen))
  const rKnee = addPt(rLegRoot, polarPt(lowerDeg + frame.rLeg[0], thighLen))
  const rAnkle = addPt(rKnee, polarPt(lowerDeg + frame.rLeg[1], shinLen))

  const shadowRx = frame.stretch > 0.7 ? 56 : Math.max(18, 34 - Math.max(0, -frame.hipY - 58) * 0.24)
  const shadowOp = frame.stretch > 0.7 ? 0.1 : Math.max(0.06, 0.13 - Math.max(0, -frame.hipY - 58) * 0.001)

  return (
    <g transform={`translate(${x},${y})`}>
      <g transform={`scale(${s * facing}, ${s})`}>
        {shadow && <ellipse cx={hip[0]} cy={3} rx={shadowRx} ry={4.5} fill={INK} opacity={shadowOp} />}
        {whipTicks && (
          <SpeedTicks x={hip[0] + 44} y={hip[1] + 6} dir={1} count={3} len={16} gap={10} color={ACCENT} width={3.6} />
        )}
        {runTicks && (
          <SpeedTicks x={hip[0] - 42} y={hip[1] - 18} dir={-1} count={3} len={18} gap={11} color={ACCENT} width={3.8} />
        )}
        {danceTicks && (
          <TickBurst cx={head[0]} cy={head[1] - 4} radius={24} len={10} count={5} startDeg={-148} endDeg={-32} color={ACCENT} width={3.6} />
        )}
        {handSpark && (
          <>
            <TickBurst cx={hip[0] - 18} cy={-6} radius={10} len={9} count={3} startDeg={155} endDeg={215} color={ACCENT} width={3.6} />
            <TickBurst cx={hip[0] + 18} cy={-6} radius={10} len={9} count={3} startDeg={-35} endDeg={25} color={ACCENT} width={3.6} />
          </>
        )}
        {splitsBurst && (
          <>
            <TickBurst cx={head[0]} cy={head[1] - 4} radius={26} len={12} count={7} startDeg={-164} endDeg={-16} color={ACCENT} width={4} />
            <TickBurst cx={hip[0] - 72} cy={-12} radius={8} len={8} count={3} startDeg={140} endDeg={210} color={INK} width={3.2} />
            <TickBurst cx={hip[0] + 72} cy={-12} radius={8} len={8} count={3} startDeg={-30} endDeg={40} color={INK} width={3.2} />
          </>
        )}

        <path d={limbPath([lLegRoot, lKnee, lAnkle])} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
        <path d={limbPath([rLegRoot, rKnee, rAnkle])} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
        <path d={limbPath([lArmRoot, lElbow, lWrist])} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
        <path d={limbPath([rArmRoot, rElbow, rWrist])} fill="none" stroke={INK} strokeWidth={limbW} strokeLinecap="butt" strokeLinejoin="bevel" />
        <path d={curvedTorsoPath(role, hip, mid, sh, lowerDeg, upperDeg, frame.lean)} fill={role === 'human' ? INK : ACCENT} />
        <circle cx={head[0]} cy={head[1]} r={headR} fill={INK} />
        {role === 'agent' && showCrown && !splitsBurst && (
          <TickBurst
            cx={head[0]}
            cy={head[1]}
            radius={headR + 5}
            len={7.5}
            count={3}
            startDeg={neckDeg - 122}
            endDeg={neckDeg - 58}
            color={ACCENT}
            width={3.4}
          />
        )}
      </g>
    </g>
  )
}

export type GymnastPassStage = 'idle' | 'crouch' | 'flip' | 'splits' | 'stick' | 'walkback'

interface TumbleRuntimeState {
  stage: GymnastPassStage
  stageStartedAt: number
  fromPose: SampledGymnast
  flipIdx: number
  targetFlips: number
  landInSplits: boolean
  curX: number
  flipStartX: number
  flipEndX: number
  flipDuration: number
  finaleEndX: number
  walkDuration: number
  peakHoverFlips: number
}

interface TumbleUiState {
  phase: GymnastPassStage
  frame: SampledGymnast
  flipNumber: number
  totalFlips: number
  landInSplits: boolean
  handSpark: boolean
  whipTicks: boolean
  splitsBurst: boolean
  showCrown: boolean
}

function nextStrideForFlip(curX: number, minRelX: number, preferredStride: number, landInSplits: boolean): number {
  const marginForSplits = landInSplits ? 14 : 6
  const avail = Math.max(24, curX - minRelX - marginForSplits)
  return Math.min(preferredStride, Math.max(32, avail * 0.48))
}

function createInitialTumbleRuntime(restX: number): TumbleRuntimeState {
  return {
    stage: 'idle',
    stageStartedAt: 0,
    fromPose: makeStandFrame(restX),
    flipIdx: 0,
    targetFlips: 1,
    landInSplits: true,
    curX: restX,
    flipStartX: restX,
    flipEndX: restX,
    flipDuration: 780,
    finaleEndX: restX,
    walkDuration: 0,
    peakHoverFlips: 1,
  }
}

function stepTumbleRuntime(
  rt: TumbleRuntimeState,
  now: number,
  restX: number,
  minRelX: number,
  maxFlips: number,
  preferredStride: number,
  heldHoverMs: number | null,
  holdSplitsMs: number,
): TumbleUiState {
  if (heldHoverMs !== null && (rt.stage === 'crouch' || rt.stage === 'flip')) {
    const hoverEarned = flipTargetFromHover(heldHoverMs, maxFlips)
    if (hoverEarned > rt.peakHoverFlips) {
      rt.peakHoverFlips = hoverEarned
      rt.targetFlips = Math.min(maxFlips, Math.max(rt.targetFlips, hoverEarned))
    }
  }

  const crouchMs = 170
  const elapsed = now - rt.stageStartedAt

  if (rt.stage === 'crouch') {
    if (elapsed < crouchMs) {
      const u = elapsed / crouchMs
      const chair = {
        relX: rt.curX - 2,
        hipY: -47,
        torsoDeg: 34,
        archDeg: -12,
        headTilt: -10,
        lArm: [218, 232] as [number, number],
        rArm: [210, 224] as [number, number],
        lLeg: [104, 168] as [number, number],
        rLeg: [94, 160] as [number, number],
        stretch: 0,
        lean: 1,
      }
      return {
        phase: 'crouch',
        frame: blendGymnastFrames(rt.fromPose, chair, u),
        flipNumber: 1,
        totalFlips: rt.targetFlips,
        landInSplits: rt.landInSplits,
        handSpark: false,
        whipTicks: false,
        splitsBurst: false,
        showCrown: true,
      }
    }
    const startX = rt.curX - 2
    const stride = nextStrideForFlip(startX, minRelX, preferredStride, rt.landInSplits)
    rt.stage = 'flip'
    rt.stageStartedAt = now
    rt.flipIdx = 0
    rt.flipStartX = startX
    rt.flipEndX = startX - stride
    rt.flipDuration = 780
  }

  if (rt.stage === 'flip') {
    const flipElapsed = now - rt.stageStartedAt
    const u = Math.max(0, Math.min(1, flipElapsed / rt.flipDuration))
    if (flipElapsed < rt.flipDuration) {
      const frame = flipFrameAt(rt.flipIdx, rt.flipStartX, rt.flipEndX, u)
      return {
        phase: 'flip',
        frame,
        flipNumber: rt.flipIdx + 1,
        totalFlips: rt.targetFlips,
        landInSplits: rt.landInSplits,
        handSpark: u >= 0.62 && u <= 0.79,
        whipTicks: u >= 0.14 && u <= 0.38,
        splitsBurst: false,
        showCrown: u < 0.34 || u > 0.86,
      }
    }

    // Reached rebound feet-contact punch — check if another flip is queued or earned by sustained hover
    const flipsDone = rt.flipIdx + 1
    rt.curX = rt.flipEndX
    if (flipsDone < rt.targetFlips) {
      const nextStartX = rt.curX
      const stride = nextStrideForFlip(nextStartX, minRelX, preferredStride, rt.landInSplits)
      rt.flipIdx = flipsDone
      rt.stageStartedAt = now
      rt.flipStartX = nextStartX
      rt.flipEndX = nextStartX - stride
      rt.flipDuration = Math.max(640, 780 - flipsDone * 35)
      const frame = flipFrameAt(rt.flipIdx, rt.flipStartX, rt.flipEndX, 0)
      return {
        phase: 'flip',
        frame,
        flipNumber: rt.flipIdx + 1,
        totalFlips: rt.targetFlips,
        landInSplits: rt.landInSplits,
        handSpark: false,
        whipTicks: false,
        splitsBurst: false,
        showCrown: true,
      }
    }

    // Move to randomized finale: splits OR crisp stick + walkback without splits
    rt.stageStartedAt = now
    if (rt.landInSplits) {
      rt.stage = 'splits'
      rt.finaleEndX = Math.max(minRelX, rt.curX - 10)
    } else {
      rt.stage = 'stick'
      rt.finaleEndX = Math.max(minRelX, rt.curX - 6)
    }
  }

  if (rt.stage === 'splits') {
    const fElapsed = now - rt.stageStartedAt
    const res = finaleSplitsFrame(rt.curX, rt.finaleEndX, rt.flipIdx + 1, holdSplitsMs, fElapsed)
    if (res.stage !== 'done') {
      return {
        phase: 'splits',
        frame: res.frame,
        flipNumber: rt.flipIdx + 1,
        totalFlips: rt.targetFlips,
        landInSplits: true,
        handSpark: false,
        whipTicks: false,
        splitsBurst: res.stage === 'hold',
        showCrown: res.stage !== 'hold',
      }
    }
    rt.curX = rt.finaleEndX
    rt.stage = 'walkback'
    rt.stageStartedAt = now
    rt.walkDuration = Math.max(520, Math.abs(restX - rt.curX) * 10.5)
  }

  if (rt.stage === 'stick') {
    const fElapsed = now - rt.stageStartedAt
    const res = finaleStickSaluteFrame(rt.curX, rt.finaleEndX, rt.flipIdx + 1, fElapsed)
    if (!res.done) {
      return {
        phase: 'stick',
        frame: res.frame,
        flipNumber: rt.flipIdx + 1,
        totalFlips: rt.targetFlips,
        landInSplits: false,
        handSpark: false,
        whipTicks: false,
        splitsBurst: false,
        showCrown: true,
      }
    }
    rt.curX = rt.finaleEndX
    rt.stage = 'walkback'
    rt.stageStartedAt = now
    rt.walkDuration = Math.max(520, Math.abs(restX - rt.curX) * 10.5)
  }

  if (rt.stage === 'walkback') {
    const wElapsed = now - rt.stageStartedAt
    if (wElapsed < rt.walkDuration) {
      return {
        phase: 'walkback',
        frame: sampleWalkBetween(rt.curX, restX, wElapsed, rt.walkDuration),
        flipNumber: rt.flipIdx + 1,
        totalFlips: rt.targetFlips,
        landInSplits: rt.landInSplits,
        handSpark: false,
        whipTicks: false,
        splitsBurst: false,
        showCrown: true,
      }
    }
    rt.stage = 'idle'
    rt.curX = restX
  }

  return {
    phase: 'idle',
    frame: makeStandFrame(restX),
    flipNumber: 0,
    totalFlips: rt.targetFlips,
    landInSplits: rt.landInSplits,
    handSpark: false,
    whipTicks: false,
    splitsBurst: false,
    showCrown: true,
  }
}

/**
 * Triggers a procedural, randomized handspring pass (1–3 flips; sometimes splits, sometimes stick + walkback)
 * ONLY when the mouse rolls near him (or on click). Hovering over him longer chains extra handsprings!
 */
function useProximityTumble({
  viewBoxW,
  viewBoxH,
  stageX,
  scale,
  restX = 96,
  minRelX = -150,
  maxFlips = 5,
  preferredStride = 74,
  enterRadiusPx = 115,
  leaveRadiusPx = 165,
  holdSplitsMs = 950,
}: {
  viewBoxW: number
  viewBoxH: number
  stageX: number
  scale: number
  restX?: number
  minRelX?: number
  maxFlips?: number
  preferredStride?: number
  enterRadiusPx?: number
  leaveRadiusPx?: number
  holdSplitsMs?: number
}) {
  const reduced = useReducedMotion()
  const svgRef = useRef<SVGSVGElement>(null)
  const nearRef = useRef(false)
  const hoverStartAtRef = useRef<number>(0)
  const anchorActorXRef = useRef<number | null>(null)
  const runtimeRef = useRef<TumbleRuntimeState>(createInitialTumbleRuntime(restX))
  const rafRef = useRef<number>(0)
  const [triggerCount, setTriggerCount] = useState(0)

  const [ui, setUi] = useState<TumbleUiState>(() => ({
    phase: 'idle',
    frame: makeStandFrame(restX),
    flipNumber: 0,
    totalFlips: 1,
    landInSplits: true,
    handSpark: false,
    whipTicks: false,
    splitsBurst: false,
    showCrown: true,
  }))

  const stopRaf = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }, [])

  const startLoop = useCallback(() => {
    if (rafRef.current) return
    const tick = (now: number) => {
      if (document.hidden) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      const heldHoverMs = nearRef.current && hoverStartAtRef.current > 0 ? now - hoverStartAtRef.current : null
      const next = stepTumbleRuntime(
        runtimeRef.current,
        now,
        restX,
        minRelX,
        maxFlips,
        preferredStride,
        heldHoverMs,
        holdSplitsMs,
      )
      setUi(next)
      if (next.phase === 'idle') {
        rafRef.current = 0
        anchorActorXRef.current = null
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [holdSplitsMs, maxFlips, minRelX, preferredStride, restX])

  useEffect(() => {
    if (reduced && triggerCount > 0) {
      setUi({
        phase: 'splits',
        frame: finaleSplitsFrame(restX, Math.max(minRelX, restX - 42), 1, holdSplitsMs, 520).frame,
        flipNumber: 1,
        totalFlips: 1,
        landInSplits: true,
        handSpark: false,
        whipTicks: false,
        splitsBurst: true,
        showCrown: false,
      })
    }
  }, [holdSplitsMs, minRelX, reduced, restX, triggerCount])

  useEffect(() => stopRaf, [stopRaf])

  const beginPass = useCallback(
    (fromPointer: boolean) => {
      if (reduced) {
        setTriggerCount((n) => n + 1)
        return
      }
      const rt = runtimeRef.current
      if (rt.stage !== 'idle') {
        // Already mid-tumble: clicking adds another flip if below cap!
        if (!fromPointer && (rt.stage === 'crouch' || rt.stage === 'flip')) {
          rt.targetFlips = Math.min(maxFlips, Math.max(rt.targetFlips, rt.flipIdx + 2))
        }
        return
      }
      const now = performance.now()
      const plan = rollRandomHandspringPlan(maxFlips)
      rt.stage = 'crouch'
      rt.stageStartedAt = now
      rt.fromPose = makeStandFrame(restX)
      rt.curX = restX
      rt.flipIdx = 0
      rt.targetFlips = plan.baseFlips
      rt.landInSplits = plan.landInSplits
      rt.peakHoverFlips = plan.baseFlips
      if (fromPointer && hoverStartAtRef.current === 0) hoverStartAtRef.current = now
      setTriggerCount((n) => n + 1)
      startLoop()
    },
    [maxFlips, reduced, restX, startLoop],
  )

  const trigger = useCallback(() => {
    beginPass(false)
  }, [beginPass])

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const s = Math.min(rect.width / viewBoxW, rect.height / viewBoxH)
      const offsetX = rect.left + (rect.width - viewBoxW * s) / 2
      const actorSvgX = stageX + ui.frame.relX * scale * 0.94
      const actorX = offsetX + actorSvgX * s
      const actorY = rect.top + rect.height * 0.56
      const distActor = Math.hypot(e.clientX - actorX, e.clientY - actorY)
      const distAnchor =
        anchorActorXRef.current !== null ? Math.hypot(e.clientX - anchorActorXRef.current, e.clientY - actorY) : distActor
      const minDist = Math.min(distActor, distAnchor)
      const active = runtimeRef.current.stage !== 'idle'

      if (!nearRef.current && minDist <= enterRadiusPx) {
        nearRef.current = true
        hoverStartAtRef.current = performance.now()
        anchorActorXRef.current = actorX
        if (!active) beginPass(true)
      } else if (nearRef.current && minDist >= leaveRadiusPx) {
        nearRef.current = false
        hoverStartAtRef.current = 0
        if (!active) anchorActorXRef.current = null
      }
    },
    [beginPass, enterRadiusPx, leaveRadiusPx, scale, stageX, ui.frame.relX, viewBoxH, viewBoxW],
  )

  const onPointerLeave = useCallback(() => {
    nearRef.current = false
    hoverStartAtRef.current = 0
    if (runtimeRef.current.stage === 'idle') anchorActorXRef.current = null
  }, [])

  return { svgRef, routine: { ...ui, reduced }, triggerCount, trigger, onPointerMove, onPointerLeave }
}

function pickStackySpot(minX: number, maxX: number): number {
  const span = Math.max(0, maxX - minX)
  if (span < 60) return Math.round((minX + maxX) / 2)
  const zone = Math.random()
  if (zone < 0.33) {
    // Left side
    return Math.round(minX + Math.random() * span * 0.14)
  }
  if (zone < 0.66) {
    // Right side
    return Math.round(maxX - Math.random() * span * 0.14)
  }
  // Random spot in the middle
  return Math.round(minX + span * (0.24 + Math.random() * 0.52))
}

/**
 * Miniature Stick-Figure Teammates (Stacky, or one per agent member) that stand calmly
 * most of the time — resting on the left, right, or random spots in the middle — and
 * occasionally stroll, dance, or sprint. Rolling near any figure triggers a handspring pass.
 */
export function JoyfulBoardWalker({
  role = 'agent',
  agentNames,
  scale = 0.25,
  height = 42,
  onDark = false,
  className = '',
  showFloor = true,
  overlay = false,
}: {
  role?: JoyfulRole
  agentNames?: string[]
  scale?: number
  height?: number
  onDark?: boolean
  className?: string
  showFloor?: boolean
  overlay?: boolean
}) {
  const reduced = useReducedMotion()
  const railRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(820)
  const [hoverNear, setHoverNear] = useState(false)
  const [hoverTitle, setHoverTitle] = useState('Stacky')

  // Stable roster key so parent re-renders don't reset figure positions
  const roster = agentNames && agentNames.length > 0 ? agentNames.slice(0, 8) : ['Stacky']
  const rosterKey = roster.join('\x00')
  const count = roster.length

  useEffect(() => {
    const el = railRef.current
    if (!el) return
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width)
      if (w > 60) setWidth(w)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  type PatrolActivity = 'walk' | 'run' | 'dance' | 'pause' | 'tumble'
  interface SingleWalkerState {
    id: number
    name: string
    activity: PatrolActivity
    xPx: number
    facing: 1 | -1
    targetX: number
    phase: number
    danceStyle: WalkerDanceStyle
    untilMs: number
    tumbleAnchorPx: number
    tumbleRt: TumbleRuntimeState
    lastFrame: SampledGymnast
    near: boolean
    hoverStartAt: number
    hoverAnchorPx: number | null
  }

  interface RenderedWalker {
    id: number
    name: string
    xPx: number
    facing: 1 | -1
    frame: SampledGymnast
    handSpark: boolean
    whipTicks: boolean
    runTicks: boolean
    danceTicks: boolean
    splitsBurst: boolean
    showCrown: boolean
    title: string
  }

  const bodyUnitPx = Math.max(0.08, scale * (role === 'agent' ? 0.94 : 1))
  const padPx = Math.round(Math.max(46, Math.min(72, width * 0.06)))
  const widthRef = useRef(width)
  widthRef.current = width
  const walkersRef = useRef<SingleWalkerState[]>([])
  const [renderList, setRenderList] = useState<RenderedWalker[]>([])

  const labelFor = (name: string, _action: string) => name || 'Stacky'

  const toRendered = useCallback((st: SingleWalkerState, overrides?: Partial<RenderedWalker>): RenderedWalker => ({
    id: st.id,
    name: st.name,
    xPx: st.activity === 'tumble' ? st.tumbleAnchorPx : st.xPx,
    facing: st.facing,
    frame: st.lastFrame,
    handSpark: false,
    whipTicks: false,
    runTicks: false,
    danceTicks: false,
    splitsBurst: false,
    showCrown: true,
    title: labelFor(st.name, 'roll near to flip!'),
    ...overrides,
  }), [])

  const pickNextActivity = useCallback((st: SingleWalkerState, now: number, w: number) => {
    const minX = padPx
    const maxX = Math.max(minX + 60, w - padPx)
    const r = Math.random()
    if (r < 0.80) {
      // Stand calmly most of the time so we never distract the user
      st.activity = 'pause'
      if (Math.random() < 0.30) st.facing = st.facing === 1 ? -1 : 1
      st.lastFrame = makeStandFrame(0)
      st.untilMs = now + 8000 + Math.random() * 10000
    } else if (r < 0.90) {
      // Occasional calm stroll to left, right, or a random spot in the middle
      st.activity = 'walk'
      st.targetX = pickStackySpot(minX, maxX)
      if (Math.abs(st.targetX - st.xPx) < 36) {
        st.targetX = pickStackySpot(minX, maxX)
      }
      st.facing = st.targetX >= st.xPx ? 1 : -1
      st.untilMs = now + 2400 + Math.random() * 2200
    } else if (r < 0.96) {
      // Rare playful dance break!
      st.activity = 'dance'
      const styles: WalkerDanceStyle[] = ['groove', 'shuffle', 'robot']
      st.danceStyle = styles[Math.floor(Math.random() * styles.length)]
      st.untilMs = now + 1800 + Math.random() * 1000
    } else {
      // Rare quick sprint toward left, right, or middle!
      st.activity = 'run'
      st.targetX = pickStackySpot(minX, maxX)
      st.facing = st.targetX >= st.xPx ? 1 : -1
      st.untilMs = now + 1400 + Math.random() * 900
    }
  }, [padPx])

  const startWalkerTumble = useCallback((st: SingleWalkerState, fromPointer: boolean) => {
    const w = widthRef.current
    if (st.activity === 'tumble') {
      if (!fromPointer && (st.tumbleRt.stage === 'crouch' || st.tumbleRt.stage === 'flip')) {
        st.tumbleRt.targetFlips = Math.min(5, Math.max(st.tumbleRt.targetFlips, st.tumbleRt.flipIdx + 2))
      }
      return
    }
    const now = performance.now()
    // Orient facing so backward tumbling travels cleanly toward center of board
    const tumbleFacing: 1 | -1 = st.xPx > w * 0.48 ? 1 : -1
    const safeMinX = Math.max(24, padPx - 14)
    const safeMaxX = Math.max(safeMinX + 40, w - padPx + 14)
    const availPx = tumbleFacing === 1 ? st.xPx - safeMinX : safeMaxX - st.xPx
    const maxBackUnits = Math.max(85, availPx / bodyUnitPx)
    const plan = rollRandomHandspringPlan(availPx > 160 ? 3 : 2)

    st.facing = tumbleFacing
    st.tumbleAnchorPx = st.xPx
    st.activity = 'tumble'
    st.tumbleRt = createInitialTumbleRuntime(0)
    st.tumbleRt.stage = 'crouch'
    st.tumbleRt.stageStartedAt = now
    st.tumbleRt.fromPose = { ...st.lastFrame, relX: 0 }
    st.tumbleRt.targetFlips = plan.baseFlips
    st.tumbleRt.landInSplits = plan.landInSplits
    st.tumbleRt.peakHoverFlips = plan.baseFlips
    st.targetX = -maxBackUnits
    if (fromPointer && st.hoverStartAt === 0) st.hoverStartAt = now
  }, [bodyUnitPx, padPx])

  useEffect(() => {
    const names = rosterKey.split('\x00')
    const w = widthRef.current
    const usable = Math.max(80, w - padPx * 2)
    const now0 = performance.now()

    const initial: SingleWalkerState[] = names.map((name, idx) => {
      // Single Stacky picks left side, right side, or a random spot in the middle;
      // multiple agents spread out cleanly across the board.
      const frac = (idx + 0.5) / names.length
      const jitter = (Math.random() - 0.5) * Math.min(48, (usable / names.length) * 0.35)
      const xPx =
        names.length === 1
          ? pickStackySpot(padPx, Math.max(padPx + 60, w - padPx))
          : Math.round(Math.max(padPx, Math.min(w - padPx, padPx + usable * frac + jitter)))
      return {
        id: idx,
        name,
        activity: 'pause',
        xPx,
        facing: idx % 2 === 0 ? 1 : -1,
        targetX: xPx,
        phase: Math.random(),
        danceStyle: 'groove',
        // Stagger wake-up times so friends stay mostly still and don't move in lockstep
        untilMs: now0 + 7000 + Math.random() * 14000,
        tumbleAnchorPx: xPx,
        tumbleRt: createInitialTumbleRuntime(0),
        lastFrame: makeStandFrame(0),
        near: false,
        hoverStartAt: 0,
        hoverAnchorPx: null,
      }
    })
    walkersRef.current = initial
    setRenderList(initial.map((st) => toRendered(st)))

    if (reduced) return

    let prevNow = now0
    let rafId = 0
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - prevNow) / 1000))
      prevNow = now
      if (document.hidden) {
        rafId = requestAnimationFrame(tick)
        return
      }

      const curW = widthRef.current
      const minX = padPx
      const maxX = Math.max(minX + 60, curW - padPx)
      let dirty = false
      const nextRendered: RenderedWalker[] = []

      for (const st of walkersRef.current) {
        const clamped = Math.max(minX, Math.min(maxX, st.xPx))
        if (clamped !== st.xPx) {
          st.xPx = clamped
          dirty = true
        }

        if (st.activity === 'tumble') {
          dirty = true
          const minRelX = typeof st.targetX === 'number' && st.targetX < -40 ? st.targetX : -260
          const maxFlips = Math.abs(minRelX) > 210 ? 5 : Math.abs(minRelX) > 140 ? 4 : 3
          const heldHoverMs = st.near && st.hoverStartAt > 0 ? now - st.hoverStartAt : null
          const res = stepTumbleRuntime(st.tumbleRt, now, 0, minRelX, maxFlips, 108, heldHoverMs, 860)

          const worldPx = st.tumbleAnchorPx + res.frame.relX * bodyUnitPx * st.facing
          st.xPx = Math.max(minX, Math.min(maxX, worldPx))

          if (res.phase === 'idle') {
            st.xPx = st.tumbleAnchorPx
            // Return calmly to standing after finishing the pass
            st.activity = 'pause'
            st.lastFrame = makeStandFrame(0)
            st.untilMs = now + 9000 + Math.random() * 10000
            nextRendered.push(toRendered(st))
          } else {
            st.lastFrame = res.frame
            nextRendered.push(
              toRendered(st, {
                xPx: st.tumbleAnchorPx,
                frame: res.frame,
                handSpark: res.handSpark,
                whipTicks: res.whipTicks,
                splitsBurst: res.splitsBurst,
                showCrown: res.showCrown,
                title: labelFor(
                  st.name,
                  res.splitsBurst ? 'stuck the splits! Hover longer for more flips' : 'back-handspring!',
                ),
              }),
            )
          }
          continue
        }

        if (now >= st.untilMs) {
          const prevAct = st.activity
          const prevFacing = st.facing
          pickNextActivity(st, now, curW)
          if (st.activity !== prevAct || st.facing !== prevFacing) dirty = true
        }

        if (st.activity === 'walk') {
          dirty = true
          const speed = 34
          st.xPx += speed * dt * st.facing
          st.phase = (st.phase + dt * 0.95) % 1
          if (
            (st.facing === 1 && st.xPx >= st.targetX) ||
            (st.facing === -1 && st.xPx <= st.targetX) ||
            st.xPx <= minX ||
            st.xPx >= maxX
          ) {
            st.xPx = Math.max(minX, Math.min(maxX, st.xPx))
            st.activity = 'pause'
            st.lastFrame = makeStandFrame(0)
            st.untilMs = now + 8000 + Math.random() * 10000
            nextRendered.push(toRendered(st))
          } else {
            st.lastFrame = sampleWalkCycle(0, st.phase)
            nextRendered.push(toRendered(st, { title: labelFor(st.name, 'strolling — roll near to flip!') }))
          }
        } else if (st.activity === 'run') {
          dirty = true
          const speed = 118
          st.xPx += speed * dt * st.facing
          st.phase = (st.phase + dt * 2.3) % 1
          if (
            (st.facing === 1 && st.xPx >= st.targetX) ||
            (st.facing === -1 && st.xPx <= st.targetX) ||
            st.xPx <= minX ||
            st.xPx >= maxX
          ) {
            st.xPx = Math.max(minX, Math.min(maxX, st.xPx))
            st.activity = 'pause'
            st.lastFrame = makeStandFrame(0)
            st.untilMs = now + 9000 + Math.random() * 10000
            nextRendered.push(toRendered(st))
          } else {
            st.lastFrame = sampleRunCycle(0, st.phase)
            nextRendered.push(toRendered(st, { runTicks: true, title: labelFor(st.name, 'sprinting! Roll near to flip!') }))
          }
        } else if (st.activity === 'dance') {
          dirty = true
          st.phase = (st.phase + dt * 1.2) % 1
          st.lastFrame = sampleDanceCycle(st.danceStyle, 0, st.phase)
          nextRendered.push(
            toRendered(st, {
              danceTicks: Math.sin(st.phase * Math.PI * 4) > 0.72,
              title: labelFor(st.name, 'dance break! Roll near to flip!'),
            }),
          )
        } else {
          nextRendered.push(toRendered(st))
        }
      }

      if (dirty) setRenderList(nextRendered)
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [bodyUnitPx, count, padPx, pickNextActivity, reduced, rosterKey, toRendered])

  const handleClientPointer = useCallback(
    (clientX: number, clientY: number) => {
      const el = railRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (!rect.width) return
      const curPx = clientX - rect.left
      const curPy = clientY - rect.top
      const actorPy = height * 0.55

      let anyNear = false
      let activeTitle = 'Stacky'
      for (const st of walkersRef.current) {
        const baseX = st.activity === 'tumble' ? st.tumbleAnchorPx : st.xPx
        const actorPx = baseX + st.lastFrame.relX * bodyUnitPx * st.facing
        const distActor = Math.hypot(curPx - actorPx, curPy - actorPy)
        const distAnchor = st.hoverAnchorPx !== null ? Math.hypot(curPx - st.hoverAnchorPx, curPy - actorPy) : distActor
        const minDist = Math.min(distActor, distAnchor)

        if (!st.near && minDist <= 58) {
          st.near = true
          st.hoverStartAt = performance.now()
          st.hoverAnchorPx = actorPx
          if (st.activity !== 'tumble') startWalkerTumble(st, true)
        } else if (st.near && minDist >= 96) {
          st.near = false
          st.hoverStartAt = 0
          if (st.activity !== 'tumble') st.hoverAnchorPx = null
        }

        if (st.near) {
          anyNear = true
          activeTitle = labelFor(st.name, '')
        }
      }
      setHoverNear(anyNear)
      setHoverTitle(activeTitle)
    },
    [bodyUnitPx, height, startWalkerTumble],
  )

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      handleClientPointer(e.clientX, e.clientY)
    },
    [handleClientPointer],
  )

  const onPointerLeave = useCallback(() => {
    for (const st of walkersRef.current) {
      st.near = false
      st.hoverStartAt = 0
      if (st.activity !== 'tumble') st.hoverAnchorPx = null
    }
    setHoverNear(false)
    setHoverTitle('Stacky')
  }, [])

  // In overlay mode (pointer-events: none), listen passively on window so buttons stay
  // 100% clickable while rolling the cursor near Stacky still triggers his handsprings.
  useEffect(() => {
    if (!overlay) return
    const onMove = (e: PointerEvent) => handleClientPointer(e.clientX, e.clientY)
    const onLeave = () => onPointerLeave()
    window.addEventListener('pointermove', onMove, { passive: true })
    document.addEventListener('pointerleave', onLeave)
    return () => {
      window.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerleave', onLeave)
    }
  }, [overlay, handleClientPointer, onPointerLeave])

  return (
    <div
      ref={railRef}
      className={`jl-walker-rail${overlay ? ' is-overlay' : ''}${onDark ? ' jl-on-dark' : ''}${hoverNear ? ' is-near' : ''}${className ? ` ${className}` : ''}`}
      style={{ height }}
      aria-hidden="true"
      title={overlay ? undefined : hoverTitle}
      onPointerMove={overlay ? undefined : onPointerMove}
      onPointerLeave={overlay ? undefined : onPointerLeave}
      onClick={
        overlay
          ? undefined
          : (e) => {
              const el = railRef.current
              if (!el) return
              const rect = el.getBoundingClientRect()
              const curPx = e.clientX - rect.left
              let best: SingleWalkerState | null = null
              let bestDist = 76
              for (const st of walkersRef.current) {
                const baseX = st.activity === 'tumble' ? st.tumbleAnchorPx : st.xPx
                const actorPx = baseX + st.lastFrame.relX * bodyUnitPx * st.facing
                const d = Math.abs(curPx - actorPx)
                if (d < bestDist) {
                  bestDist = d
                  best = st
                }
              }
              if (best) startWalkerTumble(best, false)
            }
      }
    >
      <svg className="jl-scene jl-scene-walker" viewBox={`0 0 ${width} ${height}`} width="100%" height={height} focusable="false">
        {showFloor && (
          <line x1={8} y1={height - 2} x2={Math.max(16, width - 8)} y2={height - 2} stroke={INK} strokeWidth={1} opacity={0.12} />
        )}
        {renderList.map((w) => (
          <JoyfulArticulatedSvg
            key={w.id}
            frame={w.frame}
            role={role}
            scale={scale}
            facing={w.facing}
            x={w.xPx}
            y={height - 4}
            shadow={false}
            showCrown={w.showCrown}
            handSpark={w.handSpark}
            splitsBurst={w.splitsBurst}
            whipTicks={w.whipTicks}
            runTicks={w.runTicks}
            danceTicks={w.danceTicks}
          />
        ))}
      </svg>
    </div>
  )
}

/** Calm Joyful Line spot illustrations for empty states across Woodstack. */
export function JoyfulEmptyScene({
  variant,
  compact = false,
}: {
  variant: 'agents' | 'search' | 'my-work' | 'boards' | 'list' | 'approvals-clear'
  compact?: boolean
}) {
  const isTumbleVariant = variant === 'approvals-clear' || variant === 'my-work' || variant === 'agents' || variant === 'list'
  const isList = variant === 'list'
  const prox = useProximityTumble({
    viewBoxW: isList ? 210 : 430,
    viewBoxH: isList ? 175 : 195,
    stageX: isList ? 106 : 198,
    scale: isList ? 0.68 : 0.72,
    restX: isList ? 38 : 88,
    minRelX: isList ? -64 : -140,
    maxFlips: isList ? 3 : 4,
    preferredStride: isList ? 56 : 74,
    enterRadiusPx: isList ? 75 : 115,
    leaveRadiusPx: isList ? 110 : 165,
    holdSplitsMs: isList ? 760 : 950,
  })

  if (isList) {
    const active = prox.routine.phase !== 'idle'
    return (
      <div
        className="jl-list-tumble-hit"
        title="Roll near or click to flip — hover longer for more flips"
        onPointerMove={prox.onPointerMove}
        onPointerLeave={prox.onPointerLeave}
        onClick={prox.trigger}
      >
        {active ? (
          <svg ref={prox.svgRef} className="jl-scene jl-scene-list-empty" viewBox="0 0 210 175" height={compact ? 60 : 72} aria-hidden="true" focusable="false">
            <line x1={18} y1={162} x2={192} y2={162} stroke={INK} strokeWidth={1.5} opacity={0.14} />
            <JoyfulArticulatedSvg
              frame={prox.routine.frame}
              role="agent"
              scale={0.68}
              x={106}
              y={159}
              showCrown={prox.routine.showCrown}
              handSpark={prox.routine.handSpark}
              splitsBurst={prox.routine.splitsBurst}
              whipTicks={prox.routine.whipTicks}
            />
          </svg>
        ) : (
          <svg ref={prox.svgRef} className="jl-scene jl-scene-list-empty" viewBox="0 0 140 165" height={compact ? 56 : 68} aria-hidden="true" focusable="false">
            <line x1={18} y1={154} x2={122} y2={154} stroke={INK} strokeWidth={1.5} opacity={0.14} />
            <JoyfulFigureSvg role="agent" pose="carry" facing={1} scale={0.72} x={58} y={150} showTicks={false} crown />
            <MiniCardSvg x={102} y={76} w={36} h={24} rot={-16} accent={false} className="jl-anim-card-bob" />
          </svg>
        )}
      </div>
    )
  }

  if (isTumbleVariant) {
    const tag =
      prox.routine.phase === 'splits'
        ? variant === 'approvals-clear'
          ? 'queue clear. 10.0.'
          : variant === 'my-work'
            ? 'all caught up!'
            : 'stuck the splits!'
        : prox.routine.phase === 'stick'
          ? 'clean stick!'
          : prox.routine.phase === 'walkback'
            ? 'walking it back.'
            : prox.routine.phase === 'flip'
              ? prox.routine.totalFlips > 1
                ? `handspring ×${prox.routine.totalFlips}!`
                : 'back-handspring!'
              : variant === 'approvals-clear'
                ? 'waiting for proposals.'
                : 'waiting for tasks.'

    return (
      <div
        className="jl-tumble-box"
        onPointerMove={prox.onPointerMove}
        onPointerLeave={prox.onPointerLeave}
        onClick={prox.trigger}
        title="Roll near to flip — hover longer for more handsprings"
      >
        <svg ref={prox.svgRef} className="jl-scene jl-scene-empty" viewBox="0 0 430 195" height={102} aria-hidden="true" focusable="false">
          <line x1={20} y1={182} x2={410} y2={182} stroke={INK} strokeWidth={1.5} opacity={0.16} />
          {variant === 'agents' && (
            <JoyfulFigureSvg
              role="human"
              pose={prox.routine.splitsBurst ? 'celebrate' : 'point'}
              facing={-1}
              scale={0.74}
              x={368}
              y={179}
              showTicks={prox.routine.splitsBurst}
            />
          )}
          <JoyfulArticulatedSvg
            frame={prox.routine.frame}
            role="agent"
            scale={0.72}
            x={198}
            y={179}
            showCrown={prox.routine.showCrown}
            handSpark={prox.routine.handSpark}
            splitsBurst={prox.routine.splitsBurst}
            whipTicks={prox.routine.whipTicks}
          />
          <text
            x={215}
            y={22}
            textAnchor="middle"
            fontFamily="var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)"
            fontSize={11.5}
            fontWeight={600}
            fill={SLATE}
          >
            {tag}
          </text>
        </svg>
      </div>
    )
  }

  if (variant === 'boards') {
    return (
      <svg className="jl-scene jl-scene-empty" viewBox="0 0 280 205" height={98} aria-hidden="true" focusable="false">
        <line x1={20} y1={194} x2={260} y2={194} stroke={INK} strokeWidth={1.5} opacity={0.16} />
        <JoyfulFigureSvg role="human" pose="juggle" facing={1} scale={0.84} x={92} y={190} className="jl-anim-juggle" />
        <MiniCardSvg x={54} y={46} w={38} h={25} rot={-16} className="jl-anim-card-bob" />
        <MiniCardSvg x={132} y={42} w={38} h={25} rot={16} accent className="jl-anim-card-bob-alt" />
        <JoyfulFigureSvg role="agent" pose="carry" facing={-1} scale={0.84} x={200} y={190} />
      </svg>
    )
  }

  // 'search'
  return (
    <svg className="jl-scene jl-scene-empty" viewBox="0 0 250 200" height={88} aria-hidden="true" focusable="false">
      <line x1={20} y1={190} x2={230} y2={190} stroke={INK} strokeWidth={1.5} opacity={0.16} />
      <JoyfulFigureSvg role="human" pose="stand" facing={1} scale={0.85} x={78} y={186} />
      <MiniCardSvg x={144} y={92} w={42} h={28} rot={-16} accent className="jl-anim-card-bob" />
      <text
        x={144}
        y={136}
        textAnchor="middle"
        fontFamily="var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace)"
        fontSize={10.5}
        fontWeight={600}
        fill={SLATE}
      >
        checked everywhere.
      </text>
    </svg>
  )
}

/* ---------- Quirky Mascot Moments ---------- */

export type MascotCelebrationKind = 'approved' | 'shipped' | 'joined'

const MASCOT_EVENT = 'woodstack-mascot-celebrate'
const SHIPPED_QUIPS = ['10.0! shipped it.', 'stuck the landing.', 'clean joinery.', 'one less card.']
let quipIdx = 0

export function triggerMascotCelebration(kind: MascotCelebrationKind, customQuip?: string) {
  if (typeof window === 'undefined') return
  const quip =
    customQuip ??
    (kind === 'approved'
      ? 'approved & stuck it!'
      : kind === 'joined'
        ? 'welcome to the board.'
        : SHIPPED_QUIPS[quipIdx++ % SHIPPED_QUIPS.length])
  window.dispatchEvent(new CustomEvent(MASCOT_EVENT, { detail: { kind, quip } }))
}

const LOUNGE_QUIPS = [
  '10.0 · stuck the splits!',
  'stuck the landing.',
  'put me in, coach.',
  'just warming up the joints.',
]

/**
 * Playful "Waiting for Tasks" hangout strip inside Admin -> AI Agents.
 * Stands calmly at rest until the mouse rolls near him (or clicks), then busts out
 * randomized 1–5x curved C-arch back-handsprings (more flips the longer you hover over him!),
 * landing in 180° splits or sticking cleanly and walking back without splits.
 */
export function JoyfulWaitingLounge({
  agentNames,
}: {
  agentNames: string[]
}) {
  const [quipNum, setQuipNum] = useState(0)
  const hasPartner = agentNames.length >= 2
  const stageX = hasPartner ? 185 : 210
  const prox = useProximityTumble({
    viewBoxW: 460,
    viewBoxH: 150,
    stageX,
    scale: 0.72,
    restX: 98,
    minRelX: -155,
    maxFlips: 5,
    preferredStride: 74,
    enterRadiusPx: 115,
    leaveRadiusPx: 165,
    holdSplitsMs: 950,
  })

  const replay = useCallback(() => {
    setQuipNum((q) => q + 1)
    prox.trigger()
  }, [prox.trigger])

  const r = prox.routine

  let quip = agentNames.length === 1
    ? `${agentNames[0]} · waiting for tasks.`
    : agentNames.length > 1
      ? `${agentNames.length} bots waiting for tasks.`
      : 'bots waiting for tasks.'
  if (r.phase === 'splits') quip = LOUNGE_QUIPS[(quipNum + prox.triggerCount) % LOUNGE_QUIPS.length]
  else if (r.phase === 'stick') quip = 'clean stick — no splits!'
  else if (r.phase === 'walkback') quip = r.landInSplits ? 'taking a bow.' : 'walking back to spot.'
  else if (r.phase === 'crouch' || r.phase === 'flip') {
    quip =
      r.totalFlips >= 4
        ? `×${r.totalFlips} mega combo!!`
        : r.totalFlips === 3
          ? 'triple handspring!!'
          : r.totalFlips === 2
            ? 'back-handspring ×2!'
            : 'wheee — back-handspring!'
  }

  return (
    <div
      className="jl-lounge"
      onPointerMove={prox.onPointerMove}
      onPointerLeave={prox.onPointerLeave}
      onClick={replay}
      role="button"
      tabIndex={0}
      aria-label="Stacky — AI agent mascot"
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          replay()
        }
      }}
    >
      <svg ref={prox.svgRef} className="jl-scene jl-scene-lounge" viewBox="0 0 460 150" height={94} aria-hidden="true" focusable="false">
        <line x1={16} y1={138} x2={444} y2={138} stroke={INK} strokeWidth={1.5} opacity={0.14} />
        {agentNames.slice(1, 6).map((_, idx) => {
          const standX = Math.max(308, 412 - idx * 34)
          return (
            <JoyfulFigureSvg
              key={idx}
              role="agent"
              pose={r.splitsBurst || r.phase === 'stick' ? 'celebrate' : 'stand'}
              facing={idx % 2 === 0 ? -1 : 1}
              scale={0.56}
              x={standX}
              y={135}
              showTicks={r.splitsBurst && idx === 0}
            />
          )
        })}
        <JoyfulArticulatedSvg
          frame={r.frame}
          role="agent"
          scale={0.72}
          x={stageX}
          y={135}
          showCrown={r.showCrown}
          handSpark={r.handSpark}
          splitsBurst={r.splitsBurst}
          whipTicks={r.whipTicks}
        />
      </svg>
      <div className="jl-lounge-meta">
        <span className="jl-creator-quip">{quip}</span>
      </div>
    </div>
  )
}

/**
 * Interactive mascot stage inside the "+ Add AI Agent" creation form.
 * Stands calmly until the mouse rolls near him (or reacts live to name/role/policy/boards).
 */
export function JoyfulCreatorStage({
  name,
  role,
  policyMode,
  boardCount,
  busy,
}: {
  name: string
  role: string
  policyMode: string
  boardCount: number
  busy: boolean
}) {
  const [lastSignal, setLastSignal] = useState<'idle' | 'name' | 'role' | 'policy' | 'boards'>('idle')
  const prevBoardCountRef = useRef(boardCount)
  const prox = useProximityTumble({
    viewBoxW: 440,
    viewBoxH: 150,
    stageX: 210,
    scale: 0.72,
    restX: 88,
    minRelX: -145,
    maxFlips: 4,
    preferredStride: 72,
    enterRadiusPx: 115,
    leaveRadiusPx: 165,
    holdSplitsMs: 900,
  })

  const trimmed = name.trim()

  useEffect(() => {
    if (trimmed) setLastSignal('name')
  }, [trimmed])
  useEffect(() => {
    if (role === 'viewer' || role === 'observer') setLastSignal('role')
  }, [role])
  useEffect(() => {
    if (policyMode !== 'inherit') setLastSignal('policy')
  }, [policyMode])
  useEffect(() => {
    if (boardCount !== prevBoardCountRef.current) {
      prevBoardCountRef.current = boardCount
      if (boardCount > 0) setLastSignal('boards')
    }
  }, [boardCount])

  const isReacting =
    busy ||
    !!trimmed ||
    lastSignal === 'policy' ||
    lastSignal === 'role' ||
    lastSignal === 'boards'

  const tumblingNow = prox.routine.phase !== 'idle' && !prox.routine.reduced

  if (!isReacting || tumblingNow) {
    const r = prox.routine
    let quip = 'new teammate? waiting for a task.'
    if (r.phase === 'splits') quip = '10.0 · waiting for tasks!'
    else if (r.phase === 'stick') quip = 'clean landing!'
    else if (r.phase === 'walkback') quip = 'pick a name below.'
    else if (r.phase === 'crouch' || r.phase === 'flip') {
      quip = r.totalFlips > 1 ? `back-handspring ×${r.totalFlips}!` : 'back-handspring pass!'
    }

    return (
      <div
        className="jl-creator-stage"
        onPointerMove={prox.onPointerMove}
        onPointerLeave={prox.onPointerLeave}
        onClick={prox.trigger}
        title="Roll near him to flip — hover longer for more handsprings!"
      >
        <svg ref={prox.svgRef} className="jl-scene jl-scene-creator" viewBox="0 0 440 150" height={94} aria-hidden="true" focusable="false">
          <line x1={16} y1={138} x2={424} y2={138} stroke={INK} strokeWidth={1.5} opacity={0.14} />
          <JoyfulArticulatedSvg
            frame={r.frame}
            role="agent"
            scale={0.72}
            x={210}
            y={135}
            showCrown={r.showCrown}
            handSpark={r.handSpark}
            splitsBurst={r.splitsBurst}
            whipTicks={r.whipTicks}
          />
        </svg>
        <span className="jl-creator-quip">{quip}</span>
      </div>
    )
  }

  let pose: JoyfulPose = 'point'
  let posX = 175
  let quip = 'ready when you are.'
  let showQuestion = false
  let showCards: 'none' | 'carry' | 'juggle' = 'none'

  if (busy) {
    pose = 'celebrate'
    posX = 210
    quip = 'joining the crew!'
  } else if (lastSignal === 'policy' && policyMode === 'all_writes') {
    pose = 'halt'
    posX = 195
    showQuestion = true
    quip = 'asking first. every time.'
  } else if (lastSignal === 'policy' && policyMode === 'trusted') {
    pose = 'juggle'
    posX = 210
    showCards = 'juggle'
    quip = 'no training wheels.'
  } else if (lastSignal === 'role' && (role === 'viewer' || role === 'observer')) {
    pose = 'halt'
    posX = 185
    quip = 'just looking. hands off.'
  } else if (lastSignal === 'boards' && boardCount > 0 && !trimmed) {
    pose = 'carry'
    posX = 235
    showCards = 'carry'
    quip = boardCount === 1 ? 'packing for 1 board.' : `packing for ${boardCount} boards.`
  } else if (trimmed) {
    if (boardCount > 0 && lastSignal === 'boards') {
      pose = 'carry'
      posX = 245
      showCards = 'carry'
      quip = `${trimmed.slice(0, 18)} → ready for ${boardCount} ${boardCount === 1 ? 'board' : 'boards'}.`
    } else {
      pose = 'point'
      posX = 175
      quip = trimmed.length > 14 ? `“${trimmed.slice(0, 18)}” — official.` : `“${trimmed}” — nice ring to it.`
    }
  }

  return (
    <div
      className="jl-creator-stage"
      onPointerMove={prox.onPointerMove}
      onPointerLeave={prox.onPointerLeave}
      onClick={prox.trigger}
      title="Roll near him to tumble!"
    >
      <svg ref={prox.svgRef} className="jl-scene jl-scene-creator" viewBox="0 0 420 156" height={86} aria-hidden="true" focusable="false">
        <line x1={16} y1={144} x2={404} y2={144} stroke={INK} strokeWidth={1.5} opacity={0.14} />
        <g
          className="jl-creator-actor"
          style={{ transform: `translate(${Math.round(posX * 0.85)}px, 140px)` }}
        >
          <JoyfulFigureSvg role="agent" pose={pose} facing={1} scale={0.7} x={0} y={0} />
          {showQuestion && <QuestionSpark x={-4} y={-106} scale={0.62} showNote={false} />}
          {showCards === 'carry' && <MiniCardSvg x={46} y={-76} w={34} h={22} rot={-14} accent className="jl-anim-card-bob" />}
          {showCards === 'juggle' && (
            <>
              <MiniCardSvg x={-44} y={-114} w={30} h={20} rot={-16} className="jl-anim-card-bob" />
              <MiniCardSvg x={44} y={-118} w={30} h={20} rot={16} accent className="jl-anim-card-bob-alt" />
            </>
          )}
        </g>
      </svg>
      <span className="jl-creator-quip">{quip}</span>
    </div>
  )
}

/** Tiny white-on-dark mascot icon that reacts to toast messages. */
export function JoyfulToastMascot({ text }: { text: string }) {
  const lower = text.toLowerCase()
  const isHighFive = /joined|welcome|created|added/.test(lower)
  const isCelebrate = /approved|shipped|done|complete|restored/.test(lower)
  const isHalt = /archived|rejected|undone|removed|revoked|deleted|error|failed/.test(lower)
  const isCarry = /moved|saved|updated|copied/.test(lower)

  if (isHighFive) {
    return (
      <svg className="jl-scene jl-on-dark jl-toast-mascot" viewBox="0 0 240 205" height={34} aria-hidden="true" focusable="false">
        <JoyfulFigureSvg role="human" pose="highFive" facing={1} scale={0.9} x={82} y={194} showTicks={false} shadow={false} />
        <JoyfulFigureSvg role="agent" pose="highFive" facing={-1} scale={0.9} x={158} y={194} showTicks={false} crown shadow={false} />
        <TickBurst cx={120} cy={38} radius={8} len={12} count={5} startDeg={-155} endDeg={-25} color={ACCENT} width={5} />
      </svg>
    )
  }

  const pose: JoyfulPose = isCelebrate ? 'celebrate' : isHalt ? 'halt' : isCarry ? 'carry' : 'stepIn'
  return (
    <svg className="jl-scene jl-on-dark jl-toast-mascot" viewBox="0 0 180 205" height={34} aria-hidden="true" focusable="false">
      <JoyfulFigureSvg role="agent" pose={pose} facing={1} scale={0.86} x={90} y={196} shadow={false} />
    </svg>
  )
}

/**
 * Fleeting, non-blocking bottom-right mascot celebration peek for key wins
 * (High-Five / Cheer leap — handsprings stay strictly reserved for rolling the mouse near him).
 */
export function JoyfulCelebrationPeek() {
  const [peek, setPeek] = useState<{ id: number; kind: MascotCelebrationKind; quip: string } | null>(null)

  useEffect(() => {
    let timer: number | null = null
    const onEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ kind?: MascotCelebrationKind; quip?: string }>).detail
      if (!detail?.kind) return
      if (timer !== null) window.clearTimeout(timer)
      setPeek({ id: Date.now(), kind: detail.kind, quip: detail.quip ?? 'nicely done.' })
      timer = window.setTimeout(() => {
        setPeek(null)
        timer = null
      }, 3200)
    }
    window.addEventListener(MASCOT_EVENT, onEvent)
    return () => {
      window.removeEventListener(MASCOT_EVENT, onEvent)
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])

  if (!peek) return null

  return (
    <div key={peek.id} className="jl-peek" aria-hidden="true">
      <div className="jl-peek-card">
        {peek.kind === 'shipped' ? (
          <svg className="jl-scene" viewBox="0 0 180 190" height={72} focusable="false">
            <line x1={16} y1={178} x2={164} y2={178} stroke={INK} strokeWidth={1.5} opacity={0.14} />
            <JoyfulFigureSvg role="agent" pose="celebrate" facing={1} scale={0.78} x={78} y={174} className="jl-anim-leap" />
            <MiniCardSvg x={136} y={76} w={38} h={25} rot={14} done className="jl-anim-card-bob" />
          </svg>
        ) : (
          <JoyfulHighFiveScene height={72} />
        )}
        <span className="jl-peek-quip">{peek.quip}</span>
      </div>
    </div>
  )
}
