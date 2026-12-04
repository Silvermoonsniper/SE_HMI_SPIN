import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import type { LayoutDecorationEntry, MeasurementAxis, MeasurementGraphTrace, MeasurementLine } from '../../api/types'
import { useAppStore } from '../../store/appStore'
import { useEditorStore } from '../../store/editorStore'
import { useCanvasDrag, type GeometryResult } from '../editor/useCanvasDrag'
import { MeasurementGraphPlot } from './MeasurementGraphPlot'
import { MeasurementRangeControls } from './MeasurementRangeControls'
import { MEASUREMENT_AXES, measurementAxisTitle, measurementGraphView, useMeasurementHistory, type MeasurementSession } from './measurementReadings'
import '../../styles/measurement-graph.css'

const COLORS = ['#2563cc', '#c43d69', '#087f76', '#956217', '#6d4ac9', '#b4472a']
const AXES = Object.entries(MEASUREMENT_AXES) as [MeasurementAxis, string][]
const LINE_OPTIONS: [MeasurementLine, string][] = [['solid', 'Solid'], ['dash', 'Dashed'], ['dot', 'Dotted'], ['dashdot', 'Dash-dot']]
const DEFAULT_GRAPH: NonNullable<LayoutDecorationEntry['measurementGraph']> = {
  x: 'time', traces: [{ id: 'measurement-1', y: 'potential', color: COLORS[0], line: 'dot' }],
}

interface Props {
  decoration: LayoutDecorationEntry
  isConfigure: boolean
  preferredDevices: readonly string[]
  session: MeasurementSession
  viewKey: string
  onRemove: (id: string) => void
  onGeometryChange: (id: string, geometry: GeometryResult) => void
}

export function MeasurementGraph({ decoration, isConfigure, preferredDevices, session, viewKey, onRemove, onGeometryChange }: Props) {
  const ref = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const nextTrace = useRef(2)
  const id = useId()
  const update = useEditorStore((state) => state.updateDecoration)
  const selected = useEditorStore((state) => state.selectedId === decoration.id)
  const select = useEditorStore((state) => state.setSelected)
  const online = useAppStore((state) => state.wsConnected)
  const live = useStore(session.live)
  const view = useMemo(() => measurementGraphView(session, viewKey), [session, viewKey])
  const range = useStore(view, (state) => state.range)
  const { series, bounds, window: timeWindow, historyUnavailable } = useMeasurementHistory(live, range, preferredDevices, view)
  const { x, traces } = decoration.measurementGraph || DEFAULT_GRAPH
  const [selectedTrace, setSelectedTrace] = useState(traces[0]?.id)
  const [menu, setMenu] = useState<{ trace: string; left: number; top: number } | null>(null)
  const active = traces.find((trace) => trace.id === selectedTrace) ?? traces[0]
  const styled = menu ? traces.find((trace) => trace.id === menu.trace) : undefined

  function saveGeometry(geometry: GeometryResult) {
    update(decoration.id, { left: `${geometry.left}px`, top: `${geometry.top}px`, width: `${geometry.width}px`, height: `${geometry.height}px` })
    onGeometryChange(decoration.id, geometry)
  }

  useCanvasDrag(ref, {
    enabled: true, dragHandle: '.measurement-graph-handle', minWidth: 390, minHeight: 410,
    onDragEnd: saveGeometry, onResizeEnd: saveGeometry,
  })

  useEffect(() => {
    if (!menu) return
    const element = menuRef.current
    element?.querySelector<HTMLInputElement>('input')?.focus()
    function closeOutside(event: PointerEvent) {
      if (!element?.contains(event.target as Node)) setMenu(null)
    }
    function closeOnEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return
      setMenu(null)
      returnFocus.current?.focus()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [menu])

  function updateTrace(traceId: string, patch: Partial<MeasurementGraphTrace>) {
    update(decoration.id, { measurementGraph: { x, traces: traces.map((trace) => trace.id === traceId ? { ...trace, ...patch } : trace) } })
  }

  function addTrace() {
    const used = new Set(traces.map((trace) => trace.y))
    const y = AXES.find(([axis]) => axis !== x && !used.has(axis))?.[0] ?? active?.y ?? 'potential'
    let traceId: string
    do { traceId = `measurement-${nextTrace.current++}` } while (traces.some((trace) => trace.id === traceId))
    const color = COLORS.find((value) => traces.every((trace) => trace.color !== value)) ?? COLORS[traces.length % COLORS.length]
    update(decoration.id, { measurementGraph: { x, traces: [...traces, { id: traceId, y, color, line: 'dot' }] } })
    setSelectedTrace(traceId)
  }

  function traceName(trace: MeasurementGraphTrace) {
    const matching = traces.filter((item) => item.y === trace.y)
    const suffix = matching.length > 1 ? ` · ${matching.findIndex((item) => item.id === trace.id) + 1}` : ''
    return `${measurementAxisTitle(trace.y, series)}${suffix}`
  }

  function openStyle(trace: string, left: number, top: number) {
    setSelectedTrace(trace)
    returnFocus.current = document.activeElement as HTMLElement | null
    setMenu({ trace, left: Math.max(8, Math.min(left, window.innerWidth - 265)), top: Math.max(8, Math.min(top, window.innerHeight - 220)) })
  }

  function moveWithKeyboard(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget || !ref.current) return
    const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const direction = directions[event.key]
    if (!direction) return
    event.preventDefault()
    const { offsetLeft, offsetTop, offsetWidth, offsetHeight } = ref.current
    const step = event.shiftKey ? 25 : 5
    saveGeometry({ left: Math.max(0, offsetLeft + direction[0] * step), top: Math.max(0, offsetTop + direction[1] * step), width: offsetWidth, height: offsetHeight })
  }

  return <section ref={ref} className={`deco-box measurement-graph${selected && isConfigure ? ' selected' : ''}`}
    data-deco-id={decoration.id} aria-label="Measurement graph"
    style={{ left: decoration.left, top: decoration.top, width: decoration.width, height: decoration.height }}
    onMouseDown={() => { if (isConfigure) select(decoration.id) }}>
    <header className="measurement-graph-header">
      <div className="measurement-graph-handle" aria-label="Move graph" tabIndex={0} onKeyDown={moveWithKeyboard}>
        <span className="measurement-graph-grip" aria-hidden="true" />
        <h3>Measurement graph</h3>
      </div>
      <span className="measurement-graph-status" data-live={online}><span aria-hidden="true" />{online ? 'Live' : 'Offline'}</span>
      {isConfigure && <button type="button" className="measurement-graph-remove" aria-label="Remove graph" onClick={() => {
        session.views.delete(viewKey)
        onRemove(decoration.id)
      }}>×</button>}
    </header>
    <div className="measurement-graph-controls">
      <div className="measurement-graph-field"><label htmlFor={`${id}-x`}>X axis</label>
        <select id={`${id}-x`} value={x} onChange={(event) => update(decoration.id, { measurementGraph: { x: event.target.value as MeasurementAxis, traces } })}>
          {AXES.map(([axis, label]) => <option key={axis} value={axis}>{label}</option>)}
        </select></div>
      {traces.length > 1 && <div className="measurement-graph-field"><label htmlFor={`${id}-trace`}>Trace to edit</label>
        <select id={`${id}-trace`} value={active?.id} onChange={(event) => setSelectedTrace(event.target.value)}>
          {traces.map((trace) => <option key={trace.id} value={trace.id}>{traceName(trace)}</option>)}
        </select></div>}
      <div className="measurement-graph-field"><label htmlFor={`${id}-y`}>Y axis</label>
        <select id={`${id}-y`} value={active?.y || ''} disabled={!active} onChange={(event) => active && updateTrace(active.id, { y: event.target.value as MeasurementAxis })}>
          {AXES.map(([axis, label]) => <option key={axis} value={axis}>{label}</option>)}
        </select></div>
      <button type="button" className="measurement-graph-add" onClick={addTrace}><span aria-hidden="true">+</span> Add trace</button>
    </div>
    <div className="measurement-graph-legend" aria-label="Trace legend">
      {traces.map((trace) => <button key={trace.id} type="button" aria-pressed={!trace.hidden}
        title={`${trace.hidden ? 'Show' : 'Hide'} trace. Right-click to edit its style.`}
        onClick={() => updateTrace(trace.id, { hidden: !trace.hidden })} onContextMenu={(event) => {
          event.preventDefault(); event.stopPropagation(); openStyle(trace.id, event.clientX, event.clientY)
        }} onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          openStyle(trace.id, rect.left, rect.bottom + 4)
        }}>
        <span aria-hidden="true" className={`measurement-graph-sample ${trace.line ?? 'dot'}`} style={{ '--trace-color': trace.color } as React.CSSProperties} />
        <span>{traceName(trace)}</span>
      </button>)}
    </div>
    <MeasurementGraphPlot x={x} traces={traces} series={series} window={timeWindow}
      rangeRevision={typeof range === 'object' ? `${range.start}:${range.end}` : String(range)} onStyle={openStyle} />
    <MeasurementRangeControls range={range} bounds={bounds} window={timeWindow} onChange={(range) => view.setState({ range })}
      historyUnavailable={historyUnavailable} />
    <div className="resize-handle measurement-graph-resize" aria-hidden="true" />
    {styled && menu && createPortal(<div ref={menuRef} className="measurement-graph-menu" role="dialog" aria-label="Trace style"
      style={{ left: menu.left, top: menu.top }} onContextMenu={(event) => event.preventDefault()}>
      <strong>{traceName(styled)}</strong>
      <label>Trace color<input type="color" value={styled.color} onChange={(event) => updateTrace(styled.id, { color: event.target.value })} /></label>
      <div className="measurement-graph-menu-field"><label htmlFor={`${id}-line`}>Line type</label>
        <select id={`${id}-line`} value={styled.line ?? 'dot'} onChange={(event) => updateTrace(styled.id, { line: event.target.value as MeasurementLine })}>
          {LINE_OPTIONS.map(([line, label]) => <option key={line} value={line}>{label}</option>)}
        </select></div>
      <button type="button" disabled={traces.length <= 1} onClick={() => {
        update(decoration.id, { measurementGraph: { x, traces: traces.filter((trace) => trace.id !== styled.id) } })
        setMenu(null)
      }}>Remove trace</button>
    </div>, document.body)}
  </section>
}
