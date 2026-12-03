import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import Plotly from 'plotly.js-dist-min'
import type { Data, Layout, LayoutAxis } from 'plotly.js'
import type { MeasurementAxis, MeasurementGraphTrace } from '../../api/types'
import { sampleTracePoints } from '../../store/plotStore'
import { measurementAxisTitle, measurementPoints, type MeasurementSeries, type MeasurementWindow } from './measurementReadings'

function axisGroup(axis: MeasurementAxis, series: MeasurementSeries) {
  return axis === 'argon' || axis === 'nitrogen' ? `flow:${series.latest[axis]?.unit ?? ''}` : axis
}

function graphFigure(xAxis: MeasurementAxis, traces: MeasurementGraphTrace[], series: MeasurementSeries,
  window: MeasurementWindow | undefined, rangeRevision: string) {
  const visible = traces.filter((trace) => !trace.hidden)
  const groups = [...new Set(visible.map((trace) => axisGroup(trace.y, series)))]
  const xTitle = measurementAxisTitle(xAxis, series)
  const data: Data[] = traces.map((trace) => {
    const points = trace.hidden ? { x: [], y: [] } : measurementPoints(series, xAxis, trace.y, window)
    const { x, y } = sampleTracePoints(points.x, points.y)
    const index = groups.indexOf(axisGroup(trace.y, series))
    const name = measurementAxisTitle(trace.y, series)
    return {
      uid: trace.id, type: 'scatter', mode: x.length < 2 ? 'markers' : 'lines', name,
      x, y, visible: !trace.hidden, yaxis: index <= 0 ? 'y' : `y${index + 1}`,
      line: { color: trace.color, width: 2.5, dash: trace.line }, marker: { color: trace.color, size: 8 },
      hovertemplate: `${xTitle}: %{x:.5g}<br>${name}: %{y:.5g}<extra></extra>`,
    } as Data
  })
  const axisStyle: Partial<LayoutAxis> = {
    gridcolor: '#e9eef6', zerolinecolor: '#c8d5e8', linecolor: '#d9e3f0', showline: true,
    tickfont: { color: '#536680', size: 12 }, automargin: true,
  }
  const rightAxes = Math.max(0, groups.length - 1)
  const step = rightAxes <= 1 ? 0 : 0.14
  const rightEdge = 1 - step * (rightAxes - 1 > 0 ? rightAxes - 1 : 0)
  const layout: Partial<Layout> & Record<string, unknown> = {
    autosize: true, paper_bgcolor: '#fff', plot_bgcolor: '#f9fbff', showlegend: false,
    font: { family: 'Inter, system-ui, sans-serif', color: '#233955', size: 13 },
    dragmode: 'zoom', hovermode: 'closest',
    hoverlabel: { bgcolor: '#183453', bordercolor: '#183453', font: { color: '#fff', size: 13 } },
    margin: { l: 66, r: rightAxes ? 77 : 24, t: 16, b: 54 },
    xaxis: { ...axisStyle, title: { text: xTitle, standoff: 12 }, domain: [0, rightEdge] },
    uirevision: `${xAxis}:${groups.join('|')}:${rangeRevision}`,
  }

  groups.forEach((group, index) => {
    const groupTraces = visible.filter((trace) => axisGroup(trace.y, series) === group)
    const channels = new Set(groupTraces.map((trace) => trace.y))
    const unit = group.slice(5)
    const label = channels.size > 1 ? `Gas flow${unit ? ` (${unit})` : ''}` : measurementAxisTitle(groupTraces[0].y, series)
    const color = groupTraces.length === 1 ? groupTraces[0].color : '#344d6b'
    layout[index === 0 ? 'yaxis' : `yaxis${index + 1}`] = {
      ...axisStyle, title: { text: label, font: { color }, standoff: 7 },
      ...(index > 0 ? { overlaying: 'y', side: 'right', anchor: 'free', position: rightEdge + step * (index - 1), showgrid: false } : {}),
    }
  })
  return { data, layout, hasPoints: data.some((trace) => 'x' in trace && Boolean(trace.x?.length)) }
}

function traceAt(graph: HTMLElement, traces: MeasurementGraphTrace[], x: number, y: number) {
  const chartArea = graph.querySelector('.nsewdrag')?.getBoundingClientRect()
  if (chartArea && (x < chartArea.left || x > chartArea.right || y < chartArea.top || y > chartArea.bottom)) return
  for (const shape of graph.querySelectorAll<SVGGeometryElement>('.scatterlayer .js-line, .scatterlayer .point')) {
    const matrix = shape.getScreenCTM()?.inverse()
    const group = shape.closest<SVGGElement>('.trace')
    if (!matrix || !group) continue
    const offsets = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]
    const hit = offsets.some(([dx, dy]) => {
      const point = new DOMPoint(x + dx, y + dy).matrixTransform(matrix)
      return shape.isPointInStroke(point) || (shape.classList.contains('point') && shape.isPointInFill(point))
    })
    if (hit) return traces.find((trace) => group.classList.contains(`trace${trace.id}`))
  }
}

export function MeasurementGraphPlot({ x, traces, series, window, rangeRevision, onStyle }: {
  x: MeasurementAxis
  traces: MeasurementGraphTrace[]
  series: MeasurementSeries
  window?: MeasurementWindow
  rangeRevision: string
  onStyle: (id: string, left: number, top: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const queue = useRef(Promise.resolve())
  const ready = useRef(false)
  const [error, setError] = useState(false)
  const figure = useMemo(() => graphFigure(x, traces, series, window, rangeRevision), [x, traces, series, window, rangeRevision])

  useEffect(() => {
    const element = ref.current
    if (!element) return
    const observer = new ResizeObserver(() => {
      if (!ready.current || !element.clientWidth || !element.clientHeight) return
      queue.current = queue.current.then(async () => {
        if (ready.current && element.isConnected) await Plotly.Plots.resize(element)
      }).catch(() => undefined)
    })
    observer.observe(element)
    return () => {
      observer.disconnect()
      ready.current = false
      queue.current = queue.current.then(() => { Plotly.purge(element) })
    }
  }, [])

  useEffect(() => {
    const element = ref.current
    if (!element) return
    let cancelled = false
    queue.current = queue.current.then(async () => {
      if (cancelled || !element.isConnected) return
      await Plotly.react(element, figure.data, figure.layout, {
        displaylogo: false, responsive: true, modeBarButtonsToRemove: ['lasso2d', 'select2d'],
      })
      if (!cancelled) { ready.current = true; setError(false) }
    }).catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [figure])

  function rightClick(event: MouseEvent<HTMLDivElement>) {
    if (!ref.current || event.button !== 2) return
    const trace = traceAt(ref.current, traces, event.clientX, event.clientY)
    if (!trace) return
    event.preventDefault()
    event.stopPropagation()
    onStyle(trace.id, event.clientX, event.clientY)
  }

  return <div className="measurement-graph-plot" onContextMenuCapture={rightClick}>
    <div ref={ref} className="measurement-graph-chart" role="img" aria-label="Live measurement graph" />
    {(error || !figure.hasPoints) && <p className="measurement-graph-empty" role="status">
      {error ? 'The graph could not be drawn.' : traces.every((trace) => trace.hidden) ? 'All traces are hidden'
        : series.samples.length ? 'No readings for the selected axes in this range' : 'Waiting for readings for the selected axes'}
    </p>}
  </div>
}
