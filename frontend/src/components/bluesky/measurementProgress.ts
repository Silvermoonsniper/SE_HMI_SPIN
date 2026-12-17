import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { blueskyApi, type BlueskyServer, type PlanItem, type QueueState, type Values } from '../../api/bluesky'
import { useAppStore } from '../../store/appStore'
import { parseValue, resolvePotentiostat, techniqueParameters, techniqueRows, waferSourceOptions } from '../system/waferMeasurement'
import { POTENTIOSTAT_PLAN, SAMPLE_CHANGE_PLAN } from '../system/waferSessionUpload'

interface Step {
  description: string
  technique?: string
  id?: string
}

interface Plan {
  uid?: string
  steps: Step[]
}

interface Measurement {
  server: string
  label: string
  plans: Plan[]
}

type Status = 'Pending' | 'Running' | 'Finished' | 'Paused' | 'Stopped' | 'Failed' | 'Removed' | 'Unknown'
export interface ProgressRow extends Step {
  status: Status
}

function spotName(id: unknown) {
  if (typeof id !== 'string') return ''
  const match = id.match(/^(.+)_measurement_(?:position|spot)_(.+)$/i)
  return match ? `${match[1].replace(/_/g, ' ')} · spot ${match[2]}` : id.replace(/_/g, ' ')
}

function describeTechnique(name: string, parameters: Values | null, spot: string) {
  const { duration, cycles, frequency_start, frequency_end } = parameters ?? {}
  let detail = ''
  if (typeof duration === 'number') detail = ` for ${duration} s`
  else if (typeof cycles === 'number') detail = ` for ${cycles} cycle${cycles === 1 ? '' : 's'}`
  else if (typeof frequency_start === 'number' && typeof frequency_end === 'number') {
    detail = ` from ${frequency_start} to ${frequency_end} Hz`
  }
  return `Run ${name}${detail}${spot ? ' · ' + spot : ''}`
}

function measurementPlans(state: QueueState): Plan[] {
  // Wafer uploads repeat the entire configuration in every potentiostat plan.
  type Wafers = Record<string, { measurement_positions?: Record<string, Values> }>
  const configurations = new Map<string, Wafers>()
  function stepsFor(item: PlanItem): Step[] {
    const params: Values = { ...item.kwargs }
    state.plans[item.name]?.parameters?.forEach(({ name }, index) => {
      if (item.args && index < item.args.length) params[name] = item.args[index]
    })
    const spot = spotName(params.measurement_id)
    if (item.name === SAMPLE_CHANGE_PLAN) {
      const flow = typeof params.argon_flow === 'number' && typeof params.n2_flow === 'number'
        ? ` · Ar ${params.argon_flow}, N₂ ${params.n2_flow} ml/min` : ''
      return [{ description: `Change measurement spot${spot ? ' to ' + spot : ''}${flow}` }]
    }
    if (item.name === POTENTIOSTAT_PLAN) {
      const config = params.wafer_configuration
      let wafers = config as Wafers | undefined
      if (typeof config === 'string') {
        if (!configurations.has(config)) configurations.set(config, parseValue(config) as Wafers)
        wafers = configurations.get(config)
      }
      const match = String(params.measurement_id).match(/^(.+)_(measurement_(?:position|spot)_.+)$/)
      const protocol = match && wafers?.[match[1]]?.measurement_positions?.[match[2]]?.measurement_protocol
      const techniques = techniqueRows(protocol)
      if (techniques.length) return techniques.map(({ name, id, parameters }) => ({
        description: describeTechnique(name, parameters, spot), technique: name, id,
      }))
      return [{ description: `Run potentiostat${spot ? ' · ' + spot : ''}` }]
    }
    if (item.name === 'queue_stop') return [{ description: 'Stop the queue' }]
    const plan = item.name.replace(/^(ascend_)?run_/i, '').replace(/_/g, ' ')
    const name = /^(ocv|cv|ca|cp|eis|lsv)$/i.test(plan) ? plan.toUpperCase() : plan
    return [{ description: describeTechnique(name, params, spot) }]
  }
  return state.queue.map((item) => ({ uid: item.item_uid, steps: stepsFor(item) }))
}

// The standalone Bluesky page and a layout may be open in separate browser tabs.
const STORAGE_KEY = 'bluesky_measurement_progress'
function savedMeasurement(): Measurement | null {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
    return saved?.server && Array.isArray(saved.plans) ? saved : null
  } catch {
    return null
  }
}
const useMeasurement = create<{ run: Measurement | null }>(() => ({ run: savedMeasurement() }))
window.addEventListener('storage', (event) => {
  if (event.key === STORAGE_KEY) useMeasurement.setState({ run: savedMeasurement() })
})

export function startMeasurement(server: BlueskyServer, state: QueueState) {
  const run = { server: server.id, label: server.label, plans: measurementPlans(state) }
  useMeasurement.setState({ run })
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(run))
  } catch {
    // The current page can still follow the run if browser storage is full.
  }
}

function activeTechnique(steps: Step[], queue: unknown, current: unknown) {
  // SECoP removes completed techniques and keeps the running item at the head.
  const remaining = techniqueRows(queue)
  const first = remaining[0]
  const active = first?.state === 'running' || first?.state === 'held' ? first : undefined
  const name = active?.name ?? current
  const offset = steps.length - remaining.length
  if (active?.id) {
    const index = steps.findIndex((step) => step.id === active.id)
    if (index >= 0) return index
  }
  if (name && steps[offset]?.technique === name) return offset
  return name ? steps.findIndex((step) => step.technique === name) : -1
}

function resultStatus(item: PlanItem): Status {
  switch (item.result?.exit_status) {
    case 'completed':
    case 'success': return 'Finished'
    case 'stopped':
    case 'aborted':
    case 'halted': return 'Stopped'
    case 'failed': return 'Failed'
    default: return 'Unknown'
  }
}

interface ProgressSnapshot {
  run: Measurement
  running?: string
  paused: boolean
  pending: Set<string | undefined>
  results: Map<string | undefined, Status>
}

function progressRows(snapshot: ProgressSnapshot, previous: ProgressRow[], queue: unknown, current: unknown) {
  const { run, running, paused, pending, results } = snapshot
  const rows: ProgressRow[] = []
  for (const { uid, steps } of run.plans) {
    const start = rows.length
    const result = results.get(uid)
    const isRunning = !!uid && uid === running
    if (isRunning || result === 'Stopped' || result === 'Failed') {
      // The node empties its queue before Bluesky records the plan result.
      // Keep completed techniques green through that gap and on interruption.
      const lastActive = steps.findIndex((_, index) => previous[start + index]?.status !== 'Finished')
      const observed = isRunning && steps.length > 1 ? activeTechnique(steps, queue, current) : -1
      const active = Math.max(0, lastActive, observed)
      const status: Status = isRunning ? (paused ? 'Paused' : 'Running') : result ?? 'Unknown'
      steps.forEach((step, index) => {
        rows.push({ ...step, status: index < active ? 'Finished' : index === active ? status : 'Pending' })
      })
      continue
    }
    const status = !uid ? 'Unknown' : result ?? (pending.has(uid) ? 'Pending' : 'Removed')
    for (const step of steps) rows.push({ ...step, status })
  }
  return rows
}

export function useMeasurementProgress(visible: boolean) {
  const run = useMeasurement((s) => s.run)
  const [snapshot, setSnapshot] = useState<ProgressSnapshot>()
  const [offline, setOffline] = useState(false)
  const [progress, setProgress] = useState<{ run: Measurement; rows: ProgressRow[] }>()

  useEffect(() => {
    if (!visible || !run) return
    const controller = new AbortController()
    let timer: number
    async function poll(measurement: Measurement) {
      try {
        const next = await blueskyApi.state(measurement.server, controller.signal)
        if (controller.signal.aborted) return
        const results = new Map(next.history.map((item) => [item.item_uid, resultStatus(item)]))
        const pending = new Set(next.queue.map((item) => item.item_uid))
        const running = next.running?.item_uid
        setSnapshot({ run: measurement, running, paused: next.status.manager_state === 'paused', pending, results })
        setOffline(false)
        if (measurement.plans.every(({ uid }) => uid && results.has(uid))) return
      } catch {
        if (controller.signal.aborted) return
        setOffline(true)
      }
      timer = window.setTimeout(() => void poll(measurement), 1200)
    }
    void poll(run)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [run, visible])

  const devices = useAppStore((s) => s.deviceParams)
  const sources = useMemo(() => visible ? waferSourceOptions(devices ?? {}).potentiostat : [], [devices, visible])
  const device = useAppStore((s) => visible && snapshot?.running
    ? resolvePotentiostat(undefined, sources, s.latestValues) : '')
  const { queue, active } = techniqueParameters(devices?.[device], useAppStore.getState().latestValues, device)
  const remaining = useAppStore((s) => s.latestValues[`${device}.${queue}`]?.value)
  const current = useAppStore((s) => s.latestValues[`${device}.${active}`]?.value)
  useEffect(() => {
    if (!visible || !run || snapshot?.run !== run) return
    setProgress((previous) => ({
      run, rows: progressRows(snapshot, previous?.run === run ? previous.rows : [], remaining, current),
    }))
  }, [visible, run, snapshot, remaining, current])

  const pendingRows = useMemo(() => run?.plans.flatMap(({ steps }) =>
    steps.map((step) => ({ ...step, status: 'Pending' as const }))) ?? [], [run])
  return { rows: progress?.run === run ? progress.rows : pendingRows, server: run?.label, offline }
}
