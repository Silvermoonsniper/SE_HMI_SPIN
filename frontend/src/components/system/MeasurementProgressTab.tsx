import { memo, useEffect, useRef } from 'react'
import type { LayoutDecorationEntry } from '../../api/types'
import { useEditorStore } from '../../store/editorStore'
import type { useMeasurementProgress } from '../bluesky/measurementProgress'
import { useCanvasDrag, type GeometryResult } from '../editor/useCanvasDrag'
import '../../styles/measurement-progress.css'

interface Props {
  decoration: LayoutDecorationEntry
  isConfigure: boolean
  progress: ReturnType<typeof useMeasurementProgress>
  onGeometryChange: (id: string, geometry: GeometryResult) => void
  onRemove: (id: string) => void
}

const Steps = memo(function Steps({ rows }: Pick<Props['progress'], 'rows'>) {
  const scroller = useRef<HTMLDivElement>(null)
  const running = rows.findIndex((step) => step.status === 'Running')
  useEffect(() => {
    const panel = scroller.current
    const row = panel?.querySelector<HTMLElement>('tr[data-status="Running"]')
    if (!panel || !row) return
    const header = panel.querySelector('thead')?.offsetHeight ?? 0
    if (row.offsetTop < panel.scrollTop + header || row.offsetTop + row.offsetHeight > panel.scrollTop + panel.clientHeight) {
      panel.scrollTop = row.offsetTop - header - row.offsetHeight
    }
  }, [running])

  return <div className="progress-steps" ref={scroller}>
    <table aria-label="Measurement steps">
      <thead><tr><th scope="col">Step number</th><th scope="col">Description</th><th scope="col">Status</th></tr></thead>
      <tbody>
        {rows.map(({ description, status }, index) => (
          <tr key={index} data-status={status} aria-current={status === 'Running' ? 'step' : undefined}>
            <td>{index + 1}</td><td>{description}</td><td>{status}</td>
          </tr>
        ))}
        {!rows.length && <tr><td className="progress-empty" colSpan={3}>Select <strong>Start queue</strong> in Bluesky to see measurement steps.</td></tr>}
      </tbody>
    </table>
  </div>
})

export function MeasurementProgressTab({ decoration, progress, isConfigure, onGeometryChange, onRemove }: Props) {
  const ref = useRef<HTMLElement>(null)
  const { id, left, top, width, height } = decoration
  const { rows, server, offline } = progress
  const selected = useEditorStore((s) => s.selectedId === id)
  const select = useEditorStore((s) => s.setSelected)
  const update = useEditorStore((s) => s.updateDecoration)
  const finished = rows.filter((step) => step.status === 'Finished').length

  function saveGeometry(geo: GeometryResult) {
    update(id, { left: `${geo.left}px`, top: `${geo.top}px`, width: `${geo.width}px`, height: `${geo.height}px` })
    onGeometryChange(id, geo)
  }
  useCanvasDrag(ref, {
    enabled: isConfigure, dragHandle: 'header', minWidth: 380, minHeight: 180,
    onDragEnd: saveGeometry, onResizeEnd: saveGeometry,
  })

  return <section ref={ref} id={id} aria-label="Measurement progress" data-type={decoration.type}
    className={`deco-box measurement-progress${isConfigure ? ' configure-layout' : ''}${selected ? ' selected' : ''}`}
    style={{ left, top, width, height }} onMouseDown={() => { if (isConfigure) select(id) }}>
    <header>
      <h3>Measurement progress</h3>
      {server && <span title={server}>{server}</span>}
      {rows.length > 0 && <strong role="status">{finished} / {rows.length} finished</strong>}
      {isConfigure && <button type="button" aria-label="Remove measurement progress" onClick={() => onRemove(id)}>×</button>}
    </header>
    {offline && <div className="progress-offline" role="status">QueueServer disconnected. Showing last known progress.</div>}
    <Steps rows={rows} />
    {isConfigure && <div className="resize-handle" title="Resize measurement progress" />}
  </section>
}
