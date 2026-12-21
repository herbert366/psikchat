import type { PersonalAxis } from '../appTypes'

export type RadarMode = 'coverage' | 'ratings'
const cx = 232
const cy = 142
const radius = 99
const rings = [.2, .4, .6, .8, 1]

function point(index: number, count: number, ratio = 1) {
  const angle = index * Math.PI * 2 / count - Math.PI / 2
  return [cx + Math.cos(angle) * radius * ratio, cy + Math.sin(angle) * radius * ratio] as const
}

function plotRating(axis: PersonalAxis) {
  if (axis.ratingSource !== 'declared' && axis.ratingSource !== 'corrected') return null
  const score = axis.rating
  return score !== null && Number.isFinite(score) && score >= 0 && score <= 10 ? score / 10 : null
}

export function PersonalRadar({ axes, mode }: { axes: PersonalAxis[]; mode: RadarMode }) {
  const count = axes.length
  if (mode === 'coverage') {
    const covered = axes.filter(axis => axis.coverage.hasEvidence).length
    return <svg className="personal-radar" viewBox="0 0 464 284" role="img"
      aria-label="Radar de cobertura do perfil, sem escala de notas" data-plotted-count={covered}>
      <text x={cx} y={cy} textAnchor="middle" dominantBaseline="middle">Fontes por eixo</text>
      {axes.map((axis, index) => {
        const [px, py] = point(index, count, .91)
        const [x, y] = point(index, count, 1.19)
        return <g key={axis.id}>
          <circle className={axis.coverage.hasEvidence ? 'personal-radar-dot' : 'personal-radar-grid'} cx={px} cy={py} r="5"/>
          <text x={x} y={y} textAnchor={x > cx + 10 ? 'start' : x < cx - 10 ? 'end' : 'middle'} dominantBaseline="middle">{axis.label}</text>
        </g>
      })}
    </svg>
  }
  const values = axes.map(plotRating)
  const plotted = values.filter(value => value !== null).length
  const label = 'Radar de notas informadas por você'
  return (
    <svg className="personal-radar" viewBox="0 0 464 284" role="img" aria-label={label} data-plotted-count={plotted}>
      {rings.map(ring => (
        <polygon className="personal-radar-grid" key={ring}
          points={axes.map((_, index) => point(index, count, ring).join(',')).join(' ')}/>
      ))}
      {axes.map((axis, index) => {
        const [x2, y2] = point(index, count)
        const [x, y] = point(index, count, 1.19)
        return (
          <g key={axis.id}>
            <line className="personal-radar-grid" x1={cx} y1={cy} x2={x2} y2={y2}/>
            <text x={x} y={y} textAnchor={x > cx + 10 ? 'start' : x < cx - 10 ? 'end' : 'middle'} dominantBaseline="middle">{axis.label}</text>
          </g>
        )
      })}
      {plotted === count && count >= 3 &&
        <polygon className="personal-radar-shape" points={values.map((v, i) => point(i, count, v ?? 0).join(',')).join(' ')}/>}
      {values.map((value, index) => {
        if (value === null) return null
        const [x, y] = point(index, count, value)
        return <circle className="personal-radar-dot" key={axes[index].id} cx={x} cy={y} r="4.5"/>
      })}
    </svg>
  )
}
