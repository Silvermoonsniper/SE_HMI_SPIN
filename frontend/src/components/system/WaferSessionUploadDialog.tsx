import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { blueskyApi, type BlueskyServer } from '../../api/bluesky'
import { useCanvasDrag } from '../editor/useCanvasDrag'
import { MAX_SESSION_SPOTS, POTENTIOSTAT_PLAN, SAMPLE_CHANGE_PLAN, type prepareSessionUpload } from './waferSessionUpload'

interface Props {
  upload: ReturnType<typeof prepareSessionUpload>
  modeLabel: string
  onClose: () => void
  onUploaded: (message: string) => void
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 })
const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }

function placeDialog(dialog: HTMLDialogElement, left: number, top: number) {
  const clamp = (position: number, limit: number) => Math.max(8, Math.min(position, limit - 8))
  dialog.style.left = `${clamp(left, window.innerWidth - dialog.offsetWidth)}px`
  dialog.style.top = `${clamp(top, window.innerHeight - dialog.offsetHeight)}px`
}

export function WaferSessionUploadDialog({ upload, modeLabel, onClose, onUploaded }: Props) {
  const id = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [servers, setServers] = useState<BlueskyServer[]>()
  const [serverId, setServerId] = useState('')
  const [serverError, setServerError] = useState('')
  const [access, setAccess] = useState<{ id: string; error: string; mayRunAutomatically?: boolean }>()
  const [uploadError, setUploadError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const selectedServer = servers?.find((server) => server.id === serverId)
  const destination = access?.id === serverId ? access : undefined
  const canUpload = !!selectedServer && !!destination && !destination.error && upload.items.length > 0 && !submitting

  useCanvasDrag(dialogRef, {
    enabled: true, dragHandle: '.wafer-upload-handle',
    onDragEnd: ({ left, top }) => { if (dialogRef.current) placeDialog(dialogRef.current, left, top) },
  })

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const trigger = document.activeElement as HTMLElement | null
    dialog.showModal()
    placeDialog(dialog, (window.innerWidth - dialog.offsetWidth) / 2, (window.innerHeight - dialog.offsetHeight) / 2)
    cancelRef.current?.focus()
    const fit = () => placeDialog(dialog, dialog.offsetLeft, dialog.offsetTop)
    window.addEventListener('resize', fit)
    return () => {
      window.removeEventListener('resize', fit)
      dialog.close()
      if (trigger?.isConnected) trigger.focus()
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void blueskyApi.servers(controller.signal).then((list) => {
      if (controller.signal.aborted) return
      setServers(list)
      setServerId(list[0]?.id ?? '')
    }).catch((error: Error) => { if (!controller.signal.aborted) setServerError(error.message) })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!serverId) return
    const controller = new AbortController()
    void blueskyApi.state(serverId, controller.signal).then(({ plans, status }) => {
      if (controller.signal.aborted) return
      const missing = [SAMPLE_CHANGE_PLAN, POTENTIOSTAT_PLAN].filter((plan) => !plans[plan])
      setAccess({
        id: serverId,
        error: missing.length ? `Required plans are unavailable on this QueueServer: ${missing.join(', ')}.` : '',
        mayRunAutomatically: status.manager_state === 'executing_queue' || status.queue_autostart_enabled === true,
      })
    }).catch((error: Error) => {
      if (!controller.signal.aborted) setAccess({ id: serverId, error: error.message })
    })
    return () => controller.abort()
  }, [serverId])

  const moveWithKeyboard = (event: KeyboardEvent<HTMLElement>) => {
    const dialog = dialogRef.current
    const direction = directions[event.key]
    if (!dialog || !direction) return
    event.preventDefault()
    const step = event.shiftKey ? 25 : 5
    placeDialog(dialog, dialog.offsetLeft + direction[0] * step, dialog.offsetTop + direction[1] * step)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canUpload || !selectedServer) return
    setSubmitting(true)
    setUploadError('')
    try {
      const result = await blueskyApi.command(selectedServer.id, 'add_batch', { items: upload.items })
      if (result?.success !== true) throw new Error(result?.msg || 'QueueServer did not confirm the upload.')
      onUploaded(`Uploaded ${upload.items.length} plans for ${upload.preview.length} measurement ${upload.preview.length === 1 ? 'spot' : 'spots'} to ${selectedServer.label}.`)
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : String(error))
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(<dialog ref={dialogRef} className="wafer-technique-editor wafer-upload-dialog"
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-reminder`}
    onCancel={(event) => { event.preventDefault(); if (!submitting) onClose() }}>
    <form onSubmit={(event) => void submit(event)}>
      <header className="wafer-upload-handle" tabIndex={0} title="Drag or use the arrow keys to move"
        onKeyDown={moveWithKeyboard}>
        <h3 id={`${id}-title`}>Measurement session preview</h3>
        <p>{modeLabel} · {upload.preview.length} measurement {upload.preview.length === 1 ? 'spot' : 'spots'}</p>
      </header>
      <div className="wafer-technique-editor-fields wafer-upload-fields">
        <p id={`${id}-reminder`}>Review the full session and reconfirm to add its plans to the selected Bluesky queue.</p>
        <label><span>Bluesky QueueServer</span><select value={serverId} disabled={submitting || !servers?.length}
          onChange={(event) => { setServerId(event.target.value); setAccess(undefined); setUploadError('') }}>
          {!servers?.length && <option value="">{servers || serverError ? 'No QueueServers available' : 'Loading QueueServers…'}</option>}
          {servers?.map((server) => <option key={server.id} value={server.id}>{server.label}</option>)}
        </select></label>
        {serverError && <p role="alert" className="wafer-technique-editor-error">{serverError}</p>}
        {selectedServer && !destination && <p role="status">Checking available Bluesky plans…</p>}
        {destination?.error && <p role="alert" className="wafer-technique-editor-error">{destination.error}</p>}
        {destination?.mayRunAutomatically && <p role="status">This QueueServer can start the uploaded plans automatically.</p>}
        {upload.preview.length > MAX_SESSION_SPOTS && <p role="alert" className="wafer-technique-editor-error">
          A single Bluesky upload can contain at most {MAX_SESSION_SPOTS} measurement spots.
        </p>}
        {upload.items.length > 0 && <p>{upload.items.length} plans · Position and run the potentiostat at each spot in the order below.</p>}
        <ol className="wafer-upload-spots" aria-label="Measurement session preview spots">
          {upload.preview.map(({ id, session, storage, protocol, error }) => {
            const { spotLabel, waferId, coordinatesMm, argonFlow, nitrogenFlow, flowUnit, flowSource } = session
            const flow = (value: number | null) => value === null ? 'Unavailable' : `${number.format(value)} ${flowUnit}`.trim()
            return <li key={id}>
              <strong>{spotLabel}</strong>
              <p>{waferId ?? 'Wafer ID unavailable'}{storage && <> · {storage.position}</>}</p>
              {coordinatesMm && <p>X {number.format(coordinatesMm.x)} mm · Y {number.format(coordinatesMm.y)} mm
                {coordinatesMm.z !== undefined && ` · Z ${number.format(coordinatesMm.z)} mm`}</p>}
              <p>{flowSource === 'spot' ? 'Spot flows' : flowSource === 'target' ? 'Target flows' : flowSource === 'measured' ? 'Measured flows' : 'Gas flows'}
                {' · '}Ar {flow(argonFlow)} · N₂ {flow(nitrogenFlow)}</p>
              {protocol && <details><summary>{protocol.techniques.map(({ name }) => name).join(' → ')}</summary>
                <ol className="wafer-upload-techniques">{protocol.techniques.map(({ name, parameters }, index) => <li key={index}>
                  <strong>{name}</strong><pre>{JSON.stringify(parameters, null, 2)}</pre>
                </li>)}</ol>
              </details>}
              {error && <p className="wafer-technique-editor-error">{error}</p>}
            </li>
          })}
        </ol>
      </div>
      <footer>
        {uploadError && <p role="alert" className="wafer-technique-editor-error">{uploadError}</p>}
        <button ref={cancelRef} type="button" disabled={submitting} onClick={onClose}>Cancel</button>
        <button type="submit" disabled={!canUpload}>{submitting ? 'Uploading…' : 'Reconfirm and upload'}</button>
      </footer>
    </form>
  </dialog>, document.body)
}
