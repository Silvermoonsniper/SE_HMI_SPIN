import type { CSSProperties, KeyboardEvent } from 'react'
import type { MeasurementRange, MeasurementWindow } from './measurementReadings'

const PRESETS = [
  ['20 min', 20], ['1 hour', 60], ['2 hours', 120], ['6 hours', 360],
  ['12 hours', 720], ['24 hours', 1440], ['All', 'all'],
] as const

const timestamp = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function MeasurementRangeControls({ range, bounds, window, historyUnavailable, onChange }: {
  range: MeasurementRange
  bounds?: MeasurementWindow
  window?: MeasurementWindow
  historyUnavailable: boolean
  onChange: (range: MeasurementRange) => void
}) {
  const minimum = bounds?.start ?? 0
  const maximum = bounds?.end ?? 0
  const start = window?.start ?? minimum
  const end = window?.end ?? maximum
  const span = maximum - minimum
  const position = (value: number) => span > 0 ? (value - minimum) * 100 / span : 0
  const trackStyle = { '--range-start': `${position(start)}%`, '--range-end': `${position(end)}%` } as CSSProperties

  function move(edge: 'start' | 'end', time: number) {
    const next = edge === 'start'
      ? { start: Math.min(time, end), end }
      : { start, end: Math.max(time, start) }
    if (next.start !== start || next.end !== end) onChange(next)
  }

  function moveWithArrow(event: KeyboardEvent<HTMLInputElement>, edge: 'start' | 'end', value: number) {
    const direction = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1
      : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : 0
    if (!direction) return
    event.preventDefault()
    const step = Math.max(1, Math.round(span / 1000))
    move(edge, Math.max(minimum, Math.min(maximum, value + direction * step)))
  }

  return <section className="measurement-graph-range" aria-label="Measurement time range">
    <div className="measurement-graph-presets" role="group" aria-label="Range presets">
      {PRESETS.map(([label, value]) => <button key={value} type="button" aria-pressed={range === value} onClick={() => onChange(value)}>
        {label}
      </button>)}
    </div>
    <div className="measurement-graph-slider" style={trackStyle} data-disabled={!span}>
      <div className="measurement-graph-slider-track" aria-hidden="true" />
      {(['start', 'end'] as const).map((edge) => {
        const value = edge === 'start' ? start : end
        return <input key={edge} data-edge={edge} type="range" min={minimum} max={maximum} step={1} value={value} disabled={!span}
          aria-label={edge === 'start' ? 'Range start' : 'Range end'}
          aria-valuetext={window ? timestamp.format(value) : 'No measurement data'}
          onChange={(event) => move(edge, event.currentTarget.valueAsNumber)}
          onKeyDown={(event) => moveWithArrow(event, edge, value)} />
      })}
    </div>
    <div className="measurement-graph-range-labels">
      {window ? <><time dateTime={new Date(start).toISOString()}>{timestamp.format(start)}</time>
        <time dateTime={new Date(end).toISOString()}>{timestamp.format(end)}</time></>
        : <span>Waiting for measurement timestamps</span>}
      {historyUnavailable && <span className="measurement-graph-history-warning">Stored readings unavailable</span>}
    </div>
  </section>
}
