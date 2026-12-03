import { useEffect, useMemo, useRef, useState } from 'react'
import Plotly from 'plotly.js-dist-min'
import type { LiveDocuments, LiveRow, LiveRun } from '../../api/bluesky'
import { pretty } from './PlanEditor'

export type LiveState = LiveDocuments & { rows: LiveRow[]; runs: LiveRun[] }

function cell(value: unknown) {
  if (value === undefined || value === null) return '—'
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function LivePlot({ rows, x, y }: { rows: LiveRow[]; x: string; y: string }) {
  const plot = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    const element = plot.current
    return () => { if (element) Plotly.purge(element) }
  }, [])

  useEffect(() => {
    const element = plot.current
    if (!element) return
    let cancelled = false
    const xy = rows.flatMap((row) => {
      const xValue = x === 'sequence' ? row.seq : x === 'time' ? row.time : row.data[x.slice(6)]
      const yValue = row.data[y]
      return typeof xValue === 'number' && typeof yValue === 'number' ? [{ x: xValue, y: yValue }] : []
    })
    void Plotly.react(element, [{ type: 'scatter', mode: 'lines+markers', name: y,
        x: xy.map((pair) => x === 'time' ? new Date(pair.x * 1000).toISOString() : pair.x), y: xy.map((pair) => pair.y) }], {
        margin: { l: 55, r: 20, t: 15, b: 45 }, xaxis: { title: { text: x.startsWith('field:') ? x.slice(6) : x } },
        yaxis: { title: { text: y } }, uirevision: `${x}:${y}`, autosize: true,
      }, { responsive: true, displaylogo: false }).catch(() => { if (!cancelled) setError('The live plot could not be drawn.') })
    return () => { cancelled = true }
  }, [rows, x, y])
  return <><div ref={plot} className="bs-live-plot" aria-label={`${y} live plot`} />{error && <p role="alert">{error}</p>}</>
}

function saveRows(rows: LiveRow[], columns: string[]) {
  const quote = (value: unknown) => `"${cell(value).replace(/"/g, '""')}"`
  const lines = [['sequence', 'time', ...columns].map(quote).join(','),
    ...rows.map((row) => [row.seq, row.time, ...columns.map((column) => row.data[column])].map(quote).join(','))]
  const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = 'bluesky-live-table.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function LiveTable({ live, connected, error }: { live: LiveState | null; connected: boolean; error: string }) {
  const [runId, setRunId] = useState('')
  const [stream, setStream] = useState('')
  const [plot, setPlot] = useState(false)
  const [x, setX] = useState('sequence')
  const [y, setY] = useState('')
  const latest = live?.runs[live.runs.length - 1]
  const run = live?.runs.find((item) => item.start.uid === runId) || latest
  const runRows = useMemo(() => live?.rows.filter((item) => item.run === run?.start.uid) || [], [live?.rows, run?.start.uid])
  const streams = [...new Set(runRows.map((row) => row.stream))]
  const current = streams.includes(stream) ? stream : streams.includes('primary') ? 'primary' : streams[0] || ''
  const rows = useMemo(() => runRows.filter((row) => row.stream === current), [runRows, current])
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row.data)))].sort()
  const numeric = columns.filter((column) => rows.some((row) => typeof row.data[column] === 'number'))
  const yColumn = numeric.includes(y) ? y : numeric[0]
  const xColumn = x.startsWith('field:') && !numeric.includes(x.slice(6)) ? 'sequence' : x

  return <div className="bs-live">
    <section className="bs-panel" aria-label="ZMQ live data">
      <div className="bs-panel-head"><h3>ZMQ live table</h3><span className="bs-muted">
        {live?.received ? `Last document ${new Date(live.received * 1000).toLocaleTimeString()}` : connected ? 'Waiting for a run' : 'Document publisher is unconfigured'}
      </span></div>
      {error || live?.error ? <p className="bs-warning" role="alert">{error || live?.error}</p> : null}
      <div className="bs-actions bs-table-actions">
        <label>Run <select value={run?.start.uid && runId === run.start.uid ? runId : ''} onChange={(event) => setRunId(event.target.value)}>
          <option value="">Latest run</option>
          {[...(live?.runs || [])].reverse().map((item) => <option key={item.start.uid} value={item.start.uid}>
            {item.start.scan_id ?? item.start.uid.slice(0, 8)} · {item.start.plan_name || 'Run'}
          </option>)}
        </select></label>
        <label>Stream <select value={current} disabled={!streams.length} onChange={(event) => setStream(event.target.value)}>
          {!streams.length && <option value="">—</option>}
          {streams.map((name) => <option key={name}>{name}</option>)}
        </select></label>
        <label className="bs-check"><input type="checkbox" checked={plot} disabled={!numeric.length} onChange={(event) => setPlot(event.target.checked)} /> Plot data</label>
        <button disabled={!rows.length} onClick={() => saveRows(rows, columns)}>Download CSV</button>
      </div>
      {run && <details className="bs-run-details"><summary>Run metadata · {run.stop?.exit_status || 'Running'}</summary>
        <pre>{pretty({ start: run.start, stop: run.stop })}</pre></details>}
      {plot && yColumn && <>
        <div className="bs-actions bs-table-actions"><label>X axis <select value={xColumn} onChange={(event) => setX(event.target.value)}>
          <option value="sequence">Sequence</option><option value="time">Time</option>
          {numeric.map((column) => <option key={column} value={`field:${column}`}>{column}</option>)}
        </select></label><label>Y axis <select value={yColumn} onChange={(event) => setY(event.target.value)}>
          {numeric.map((column) => <option key={column}>{column}</option>)}
        </select></label></div>
        <LivePlot rows={rows} x={xColumn} y={yColumn} />
      </>}
      <div className="bs-table-scroll"><table className="bs-table">
        <thead><tr><th scope="col">Sequence</th><th scope="col">Time</th>{columns.map((column) => <th scope="col" key={column}>{column}</th>)}</tr></thead>
        <tbody>{[...rows].reverse().map((row, index) => <tr key={`${row.seq}-${index}`}>
          <td>{row.seq}</td><td>{row.time === null ? '—' : new Date(row.time * 1000).toLocaleTimeString()}</td>
          {columns.map((column) => <td key={column} className="bs-ellipsis" title={cell(row.data[column])}>{cell(row.data[column])}</td>)}
        </tr>)}</tbody>
      </table>{!rows.length && <p className="bs-empty">No readings for this run.</p>}</div>
    </section>
    <section className="bs-panel" aria-label="QueueServer output"><div className="bs-panel-head"><h3>QueueServer output</h3></div>
      <pre className="bs-output">{live?.output || 'No console output received.'}</pre>
    </section>
  </div>
}
