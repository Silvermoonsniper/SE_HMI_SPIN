import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { blueskyApi, type BlueskyServer, type LiveRun, type PlanItem, type QueueState, type Values } from '../api/bluesky'
import { Experiments } from '../components/bluesky/Experiments'
import { startMeasurement } from '../components/bluesky/measurementProgress'
import { KernelConsole } from '../components/bluesky/KernelConsole'
import { LiveTable, type LiveState } from '../components/bluesky/LiveTable'
import { PlanEditor, pretty } from '../components/bluesky/PlanEditor'
import { CustomMetadata, QueueBoard, type QueueAction } from '../components/bluesky/QueueBoard'
import { appConfirm } from '../store/dialogStore'
import '../styles/bluesky.css'

const EMPTY: QueueState = { status: { manager_state: 'offline' }, queue: [], running: null, history: [], plans: {}, devices: {} }

function deviceNames(devices: Record<string, Values>, parent = ''): string[] {
  return Object.entries(devices).flatMap(([name, description]) => {
    const path = parent ? `${parent}.${name}` : name
    return [path, ...deviceNames((description.components || {}) as Record<string, Values>, path)]
  })
}

function PlanProgress({ run, paused, documents, liveError }: {
  run?: LiveRun; paused: boolean; documents: boolean; liveError: boolean
}) {
  const labelId = useId()
  const detailsId = useId()
  const points = run?.start.num_points
  const received = run?.primary_events ?? 0
  const total = points && Number.isSafeInteger(points) && points > 0 ? points : undefined
  const completed = total === undefined ? undefined : Math.min(received, total)
  const progress = total && completed !== undefined
    ? `${completed} / ${total} points · ${Math.floor(completed / total * 100)}%`
    : received ? `${received} points recorded` : 'Waiting for scan data'
  const detail = documents ? liveError ? 'Live data unavailable' : progress : 'Document publisher unconfigured'

  return <div className="bs-plan-progress" data-paused={paused}>
    <div className="bs-plan-progress-label">
      <strong id={labelId}>Plan progress</strong>
      <span id={detailsId}>{paused ? 'Paused · ' : ''}{detail}</span>
    </div>
    <progress aria-labelledby={labelId} aria-describedby={detailsId} max={total} value={completed} />
  </div>
}

function ControlBar({ state, live, liveError, busy, online, server, onAction }: {
  state: QueueState; live: LiveState | null; liveError: string; busy: boolean; online: boolean; server: BlueskyServer; onAction: QueueAction
}) {
  const { status, running } = state
  const idle = status.manager_state === 'idle'
  const paused = status.manager_state === 'paused'
  const active = status.manager_state === 'executing_queue'
  const environment = Boolean(status.worker_environment_exists)
  const writable = online && !busy
  const controls = writable && !server.notepad && environment
  const planActive = online && !server.notepad && (running || active || paused)
  const liveRun = planActive ? [...(live?.runs ?? [])].reverse().find(({ start, stop }) => !stop && (
    state.open_run_uids?.includes(start.uid)
      ?? (Boolean(running?.item_uid) && start.queue_server?.queue_item_uid === running?.item_uid)
  )) : undefined
  const run = liveRun?.start

  async function confirm(action: string, message: string) {
    if (await appConfirm(message, 'Bluesky Run Engine')) await onAction(action)
  }

  return <section className="bs-panel bs-controls" aria-label="Run Engine controls">
    <div className="bs-control-title">
      <span className={`bs-status-dot ${online ? 'online' : ''}`} aria-hidden="true" />
      <strong>{online ? 'ZMQ online' : 'ZMQ offline'}</strong>
      <span>{online ? status.manager_state.replace(/_/g, ' ') : 'QueueServer disconnected'}</span>
      <span>Environment {environment ? 'open' : 'closed'}</span>
      <span>Run Engine {status.re_state || '—'}</span>
      {status.queue_stop_pending && <span className="bs-warning">Queue stop pending</span>}
      {status.pause_pending && <span className="bs-warning">Pause pending</span>}
    </div>
    <div className="bs-actions">
      <button className="bs-primary" disabled={!controls || !idle || !state.queue.length} onClick={() => void onAction('start')}>Start queue</button>
      <button disabled={!controls || !active || status.pause_pending} onClick={() => void onAction('pause', { option: 'immediate' })}>Pause</button>
      <button disabled={!controls || !paused} onClick={() => void onAction('resume')}>Resume</button>
      <button disabled={!controls || !paused} onClick={() => void onAction('stop')}>Stop plan</button>
      <button disabled={!controls || !(paused || active)} onClick={() => void confirm('skip', 'Stop the current plan and start the next queued plan?')}>Skip plan</button>
      <button disabled={!controls || (!active && !paused) || status.queue_stop_pending} onClick={() => void onAction('stop_queue')}>Stop after current</button>
      {status.queue_stop_pending && <button disabled={!controls} onClick={() => void onAction('cancel_stop')}>Cancel queue stop</button>}
      <details className="bs-control-menu">
        <summary>Environment and Run Engine</summary>
        <div className="bs-actions">
          <button disabled={!writable || !idle || environment} onClick={() => void onAction('open_environment')}>Open environment</button>
          <button disabled={!writable || !idle || !environment} onClick={() => void onAction('close_environment')}>Close environment</button>
          <button disabled={!writable || !environment} onClick={() => void confirm('destroy_environment', 'Destroy the active Run Engine environment?')}>Destroy environment</button>
          <button disabled={!controls || !active || status.pause_pending} onClick={() => void onAction('pause', { option: 'deferred' })}>Pause at checkpoint</button>
          <button disabled={!controls || !paused} onClick={() => void confirm('abort', 'Abort the paused plan?')}>Abort plan</button>
          <button disabled={!controls || !paused} onClick={() => void confirm('halt', 'Halt the paused plan?')}>Halt plan</button>
        </div>
      </details>
    </div>
    <div className="bs-running"><strong>Running plan</strong> {run?.plan_name || running?.name || '—'}
      {run?.scan_id !== undefined && <span>Scan {run.scan_id}</span>}
      {run?.time && <span>Started {new Date(run.time * 1000).toLocaleTimeString()}</span>}
      {running?.item_uid && <code className="bs-muted">{running.item_uid}</code>}
      {running && <details className="bs-run-details"><summary>Plan parameters</summary><pre>{pretty(running)}</pre></details>}
    </div>
    {planActive && <PlanProgress run={liveRun} paused={paused} documents={server.documents} liveError={Boolean(liveError || live?.error)} />}
  </section>
}

function ServerWorkspace({ server, active }: { server: BlueskyServer; active: boolean }) {
  const [tab, setTab] = useState<'engine' | 'live' | 'console'>('engine')
  const [snapshot, setSnapshot] = useState<QueueState>(EMPTY)
  const [online, setOnline] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const actionInFlight = useRef(false)
  const requestNumber = useRef(0)
  const [pollEpoch, setPollEpoch] = useState(0)
  const [live, setLive] = useState<LiveState | null>(null)
  const [liveError, setLiveError] = useState('')
  const liveVersion = useRef(-1)
  const [editor, setEditor] = useState<{ item: PlanItem | null; editing: boolean; revision: number }>({ item: null, editing: false, revision: 0 })
  const [custom, setCustom] = useState<Values>({})

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let timer: number
    async function poll() {
      const request = ++requestNumber.current
      try {
        const next = await blueskyApi.state(server.id, controller.signal)
        if (controller.signal.aborted || request !== requestNumber.current) return
        setSnapshot(next)
        setOnline(true)
        setConnectionError('')
      } catch (reason) {
        if (!controller.signal.aborted && request === requestNumber.current) {
          setOnline(false)
          setConnectionError((reason as Error).message)
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 1200)
      }
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [server.id, pollEpoch, active])

  useEffect(() => {
    if (!active || server.notepad) return
    const controller = new AbortController()
    let timer: number
    async function poll() {
      try {
        const next = await blueskyApi.live(server.id, liveVersion.current, controller.signal)
        if (controller.signal.aborted) return
        liveVersion.current = next.version
        setLive((previous) => ({ ...next, rows: next.rows || previous?.rows || [], runs: next.runs || previous?.runs || [] }))
        setLiveError('')
      } catch (reason) {
        if (!controller.signal.aborted) setLiveError((reason as Error).message)
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 1000)
      }
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [server.id, server.notepad, active])

  const onAction: QueueAction = async (action, data = {}) => {
    if (!online || actionInFlight.current) return false
    actionInFlight.current = true
    setBusy(true)
    setActionError('')
    try {
      const result = await blueskyApi.command(server.id, action, data)
      if (action === 'start' && result?.success !== false) startMeasurement(server, snapshot)
      return true
    } catch (reason) {
      setActionError((reason as Error).message)
      return false
    } finally {
      actionInFlight.current = false
      setBusy(false)
      setPollEpoch((value) => value + 1)
    }
  }
  function load(item: PlanItem | null, editing: boolean) {
    setEditor((current) => ({ item, editing, revision: current.revision + 1 }))
  }

  return <div className="bs-workspace">
    <nav className="bs-views" aria-label="Bluesky views">
      <button type="button" aria-pressed={tab === 'engine'} onClick={() => setTab('engine')}>Run Engine</button>
      {!server.notepad && <>
        <button type="button" aria-pressed={tab === 'live'} onClick={() => setTab('live')}>Live Table</button>
        <button type="button" aria-pressed={tab === 'console'} onClick={() => setTab('console')}>IPython Console</button>
      </>}
    </nav>
    <div className="bs-view-content">
      <ControlBar state={snapshot} live={live} liveError={liveError} busy={busy} online={online} server={server} onAction={onAction} />
      {connectionError && <p className="bs-warning" role="status">{connectionError} <button type="button" onClick={() => setPollEpoch((value) => value + 1)}>Reconnect</button></p>}
      {actionError && <p className="bs-error bs-alert" role="alert">{actionError} <button type="button" onClick={() => setActionError('')}>Dismiss</button></p>}
      <div className="bs-engine" hidden={tab !== 'engine'}>
        <div className="bs-editor-column">
          <PlanEditor key={editor.revision} plans={snapshot.plans} devices={deviceNames(snapshot.devices)} item={editor.item} editing={editor.editing}
            enabled={online && !busy} canExecute={online && !busy && !server.notepad && Boolean(snapshot.status.worker_environment_exists) && snapshot.status.manager_state === 'idle'}
            custom={custom} onReset={() => load(null, false)} onSubmit={(action, item) => {
              void onAction(action, { item }).then((success) => { if (success && action === 'update') load(item, false) })
            }} />
          {!server.notepad && <CustomMetadata custom={custom} enabled={online && !busy} onChange={setCustom} onAction={onAction} />}
          {!server.notepad && server.redis && <Experiments server={server.id} ready={online && !busy && snapshot.status.manager_state === 'idle'} />}
        </div>
        <QueueBoard snapshot={snapshot} writable={online && !busy} onAction={onAction} onLoad={load} custom={custom} onError={setActionError} />
      </div>
      {tab === 'live' && <LiveTable live={live} connected={server.documents} error={liveError} />}
      {!server.notepad && <div hidden={tab !== 'console'}>
        <KernelConsole server={server} kernelState={snapshot.status.ip_kernel_state} visible={tab === 'console' && active} />
      </div>}
    </div>
  </div>
}

export function BlueskyWorkspace({ active = true }: { active?: boolean }) {
  const pickerId = useId()
  const [servers, setServers] = useState<BlueskyServer[]>()
  const [serverId, setServerId] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    blueskyApi.servers(controller.signal).then((options) => {
      if (controller.signal.aborted) return
      setServers(options)
      setServerId((current) => options.some((item) => item.id === current) ? current : options[0]?.id || '')
      setError('')
    }).catch((reason: Error) => { if (!controller.signal.aborted) setError(reason.message) })
    return () => controller.abort()
  }, [attempt])
  const server = servers?.find((item) => item.id === serverId)

  return <section className="bluesky" aria-label="Bluesky">
    <header className="bs-header"><h2>Bluesky</h2>
      {servers?.length ? <div className="bs-server-picker"><label htmlFor={pickerId}>QueueServer</label>
        <select id={pickerId} value={serverId} onChange={(event) => setServerId(event.target.value)}>
        {servers.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></div> : null}
      {server && <span className="bs-muted">Group {server.user_group}{server.notepad ? ' · Notepad mode' : ''}</span>}
    </header>
    {server ? <ServerWorkspace key={server.id} server={server} active={active} /> : <div className="bs-empty" role="status">
      {error ? <>{error} <button type="button" onClick={() => { setError(''); setAttempt((value) => value + 1) }}>Retry</button></>
        : servers ? 'No QueueServer is configured. Set QSERVER_ZMQ_CONTROL_ADDRESS or BLUESKY_SERVERS on the web server.' : 'Loading QueueServers…'}
    </div>}
  </section>
}

export default function BlueskyPage() {
  return <main className="bluesky-standalone"><Link to="/">Back to start</Link><BlueskyWorkspace /></main>
}
