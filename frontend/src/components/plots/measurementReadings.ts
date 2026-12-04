import { useEffect, useMemo } from 'react'
import { createStore, useStore, type StoreApi } from 'zustand'
import { api } from '../../api/client'
import type { DeviceParamsMap, HistorySample, LatestValue, LatestValues, MeasurementAxis } from '../../api/types'
import { splitKey, useAppStore } from '../../store/appStore'
import { normalizePlotEventTimestamp } from '../../store/plotStore'
import { gasFlowReadings, type GasKind, parseValue } from '../system/waferMeasurement'

export const MEASUREMENT_AXES: Record<MeasurementAxis, string> = {
  potential: 'Potential (V)', current: 'Current (A)', time: 'Time', argon: 'Argon flow', nitrogen: 'N2 flow',
}

type Channel = Exclude<MeasurementAxis, 'time'>
type Reading = { value: number; unit: string; source: string }
type Observation = Reading & { payload: LatestValue; rank: number }
type Observations = Partial<Record<Channel, Observation>>
type Readings = Partial<Record<Channel, Reading>>

interface MeasurementSample {
  timestamp: number
  readings: Readings
  changed: Channel[]
}

export interface MeasurementSeries {
  start: number | null
  samples: readonly MeasurementSample[]
  latest: Readings
}

export interface MeasurementWindow {
  start: number
  end: number
}

/** Minutes for a rolling window, or absolute measurement timestamps for a fixed window. */
export type MeasurementRange = 'all' | number | MeasurementWindow

interface MeasurementGraphView {
  range: MeasurementRange
  oldest?: { sourceKey: string; timestamp?: number; failed?: boolean }
  history?: MeasurementWindow & { sourceKey: string; samples: MeasurementSample[]; failed?: boolean }
}

export interface MeasurementSession {
  live: StoreApi<MeasurementSeries>
  views: Map<string, StoreApi<MeasurementGraphView>>
}

const CHANNELS: Channel[] = ['potential', 'current', 'argon', 'nitrogen']
const MAX_SAMPLES = 8000
const MINUTE_MS = 60_000
const HISTORY_BUCKETS = 400

function gasKind(text: unknown): GasKind | undefined {
  if (typeof text !== 'string') return undefined
  const name = text.normalize('NFKC').trim().toLowerCase()
  if (name === 'ar' || name === 'argon') return 'argon'
  if (name === 'n2' || name === 'nitrogen' || name === 'nitrogen gas') return 'nitrogen'
}

function scalar(value: unknown) {
  const parsed = parseValue(value)
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : undefined
}

function baseElectricalValue(value: number, unit: string, channel: 'potential' | 'current') {
  const target = channel === 'potential' ? 'V' : 'A'
  if (!unit || unit === target) return value
  if (!unit.endsWith(target)) return undefined
  const scales: Record<string, number> = { k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12 }
  const scale = scales[unit.slice(0, -1).replace(/[µμ]/g, 'u')]
  return scale === undefined ? undefined : value * scale
}

function collectReadings(values: LatestValues, devices: DeviceParamsMap, preferred: Set<string>): Observations {
  const found: Observations = {}

  function offer(channel: Channel, payload: LatestValue, value: number | undefined | null, unit: string, source: string, rank: number) {
    if (value == null || !Number.isFinite(value)) return
    if (rank > (found[channel]?.rank ?? -1)) found[channel] = { value, unit, source, payload, rank }
  }

  for (const key in values) {
    const { device, param } = splitKey(key)
    const mainKey = `${device}.value`
    if (!param && values[mainKey]) continue
    const source = param ? key : mainKey
    const main = values[key]
    const pushed = param === 'value' ? values[device] : undefined
    // Spin pushes main values under the module key between full SECoP frames.
    // Keep the parameter key as the source so stored history and live data match.
    const payload = pushed && (pushed.timestamp_ms ?? -Infinity) > (main.timestamp_ms ?? -Infinity) ? pushed : main
    const readingUnit = payload.unit || main.unit || ''
    if (/(?:^|\.)(error|disabled)$/i.test(payload.state)) continue
    const name = [device, devices[device]?.original_name, devices[device]?.module_name].filter(Boolean).join(' ')
    const onLayout = preferred.has(device) || preferred.has(devices[device]?.original_name || '')
    const priority = onLayout ? 20 : 0
    const detected = /(?:^|[_.-])(potential|current)(?:\.value)?$/i.exec(key)?.[1]?.toLowerCase()
    if (detected === 'potential' || detected === 'current') {
      const value = scalar(payload.value)
      const unit = detected === 'potential' ? 'V' : 'A'
      if (value !== undefined) offer(detected, payload, baseElectricalValue(value, readingUnit.trim(), detected), unit, source,
        priority + (/potentiostat|biologic/i.test(name) ? 4 : 1))
    }
    if (!param || param === 'value' || /(?:^|_)flow$/i.test(param)) {
      const gas = gasKind(values[`${device}._gastype`]?.value) || gasKind(values[`${device}.gas_type`]?.value)
      const named = /(?:^|[_. -])(?:argon(?:[_. -]flow)?|ar[_. -]flow)(?:[_. -]|$)/i.test(key) ? 'argon'
        : /(?:^|[_. -])(?:nitrogen(?:[_. -]flow)?|n2[_. -]flow)(?:[_. -]|$)/i.test(key) ? 'nitrogen' : undefined
      const measuredFlow = /mass.?flow|mfc|flow/i.test(name) || /(?:l[n]?\/(?:min|s)|sccm|slm)/i.test(readingUnit)
      const channel = gas && measuredFlow ? gas : named
      if (channel) offer(channel, payload, scalar(payload.value), readingUnit, source, priority + (gas ? 5 : 3))

      if ((!param || param === 'value') && (typeof payload.value === 'object' || (typeof payload.value === 'string' && payload.value.startsWith('{')))) {
        const group = gasFlowReadings(devices, values, device, 'value', payload)
        offer('argon', payload, group.argon, group.unit, source, priority + 2)
        offer('nitrogen', payload, group.nitrogen, group.unit, source, priority + 2)
      }
    }
  }
  return found
}

const EMPTY_SERIES: MeasurementSeries = { start: null, samples: [], latest: {} }

export function createMeasurementSession(): MeasurementSession {
  return { live: createStore<MeasurementSeries>(() => EMPTY_SERIES), views: new Map() }
}

export function measurementGraphView(session: MeasurementSession, key: string) {
  const cached = session.views.get(key)
  if (cached) return cached
  const view = createStore<MeasurementGraphView>(() => ({ range: 20 }))
  session.views.set(key, view)
  return view
}

function changedChannels(next: Observations, previous: Observations) {
  return CHANNELS.filter((channel) => {
    const reading = next[channel]
    const prior = previous[channel]
    return reading && (prior?.payload !== reading.payload || prior.source !== reading.source || prior.value !== reading.value || prior.unit !== reading.unit)
  })
}

function snapshot(observations: Observations): Readings {
  const readings: Readings = {}
  for (const channel of CHANNELS) {
    const reading = observations[channel]
    if (reading) readings[channel] = { source: reading.source, value: reading.value, unit: reading.unit }
  }
  return readings
}

/** Record live measurements for the open layout, including while its plots are hidden. */
export function useMeasurementCapture(session: MeasurementSession, preferredDevices: readonly string[], enabled: boolean) {
  useEffect(() => {
    if (!enabled) return
    const preferred = new Set(preferredDevices)
    const previous = session.live.getState()
    let observations: Observations = {}
    let { start, latest } = previous
    let timer: number | undefined
    const samples = previous.samples.slice()

    const publish = () => {
      timer = undefined
      session.live.setState({ start, latest, samples: samples.slice() })
    }

    function capture(values: LatestValues, devices: DeviceParamsMap) {
      const next = collectReadings(values, devices, preferred)
      const changed = changedChannels(next, observations)
      observations = next
      if (!changed.length) return
      const timestamp = Math.max(samples[samples.length - 1]?.timestamp ?? 0,
        ...changed.map((channel) => normalizePlotEventTimestamp(next[channel]!.payload.timestamp_ms, true)))
      start ??= timestamp
      const readings = snapshot(next)
      latest = { ...latest, ...readings }
      const last = samples[samples.length - 1]
      if (last?.timestamp === timestamp) {
        samples[samples.length - 1] = { timestamp, readings, changed: Array.from(new Set([...last.changed, ...changed])) }
      } else {
        samples.push({ timestamp, readings, changed })
        if (samples.length > MAX_SAMPLES) samples.splice(0, Math.floor(MAX_SAMPLES / 10))
      }
      if (timer === undefined) timer = window.setTimeout(publish, 50)
    }

    const current = useAppStore.getState()
    capture(current.latestValues, current.deviceParams ?? {})
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.latestValues !== previous.latestValues || state.deviceParams !== previous.deviceParams) {
        capture(state.latestValues, state.deviceParams ?? {})
      }
    })
    return () => {
      unsubscribe()
      if (timer !== undefined) {
        window.clearTimeout(timer)
        publish()
      }
    }
  }, [session, preferredDevices, enabled])
}

function keysForReadings(latest: Readings) {
  const sources = new Set<string>()
  const gasKeys = new Set<string>()
  for (const channel of CHANNELS) {
    const key = latest[channel]?.source
    if (!key) continue
    sources.add(key)
    if (channel === 'argon' || channel === 'nitrogen') {
      const { device } = splitKey(key)
      gasKeys.add(`${device}._gastype`)
      gasKeys.add(`${device}.gas_type`)
    }
  }
  return JSON.stringify({ sources: Array.from(sources), gasKeys: Array.from(gasKeys) })
}

function replayHistory(rows: Record<string, HistorySample[]>, gasKeys: string[], preferredDevices: readonly string[],
  start: number, end: number) {
  const app = useAppStore.getState()
  const preferred = new Set(preferredDevices)
  const values: LatestValues = {}
  for (const key of gasKeys) {
    // Some older recordings contain the flow but omit its static gas identifier.
    if (!rows[key]?.length && app.latestValues[key]) values[key] = app.latestValues[key]
  }
  const ordered = Object.entries(rows).flatMap(([key, samples]) => samples.map((sample) => ({ key, sample })))
    .sort((a, b) => a.sample.timestamp_ms - b.sample.timestamp_ms || a.sample.id - b.sample.id)
  let previous: Observations = {}
  const result: MeasurementSample[] = []
  for (let index = 0; index < ordered.length;) {
    const time = ordered[index].sample.timestamp_ms
    do {
      const { key, sample } = ordered[index++]
      values[key] = sample
    } while (ordered[index]?.sample.timestamp_ms === time)
    const next = collectReadings(values, app.deviceParams ?? {}, preferred)
    const changed = changedChannels(next, previous)
    previous = next
    if (changed.length && time >= start && time <= end) {
      result.push({ timestamp: time, readings: snapshot(next), changed })
    }
  }
  return result
}

export function useMeasurementHistory(live: MeasurementSeries, range: MeasurementRange, preferredDevices: readonly string[],
  view: StoreApi<MeasurementGraphView>) {
  const sourceKey = keysForReadings(live.latest)
  const { sources, gasKeys } = useMemo(() => JSON.parse(sourceKey) as { sources: string[]; gasKeys: string[] }, [sourceKey])
  const oldest = useStore(view, (state) => state.oldest)
  const history = useStore(view, (state) => state.history)

  useEffect(() => {
    const cached = view.getState().oldest
    if (!sources.length || (cached?.sourceKey === sourceKey && !cached.failed)) return
    const controller = new AbortController()
    api.deviceHistory({ keys: sources, limit: 1, includeLive: true }, controller.signal).then(({ samples }) => {
      const first = Object.values(samples ?? {}).flat()[0]
      if (!controller.signal.aborted) view.setState({ oldest: { sourceKey, timestamp: first?.timestamp_ms } })
    }).catch(() => {
      if (!controller.signal.aborted) view.setState({ oldest: { sourceKey, failed: true } })
    })
    return () => controller.abort()
  }, [sourceKey, sources, view])

  const liveStart = live.samples[0]?.timestamp
  const liveEnd = live.samples[live.samples.length - 1]?.timestamp
  const storedStart = oldest?.sourceKey === sourceKey ? oldest.timestamp : undefined
  const bounds = liveStart === undefined || liveEnd === undefined ? undefined
    : { start: Math.min(liveStart, storedStart ?? liveStart), end: liveEnd }
  const window = !bounds || range === 'all' ? bounds
    : typeof range === 'number' ? { start: Math.max(bounds.start, bounds.end - range * MINUTE_MS), end: bounds.end }
    : { start: Math.max(bounds.start, Math.min(bounds.end, range.start)), end: Math.min(bounds.end, Math.max(bounds.start, range.end)) }

  const needsHistory = window && liveStart !== undefined && storedStart !== undefined && window.start < liveStart
  const fixed = typeof range === 'object'
  const queryStart = needsHistory ? (fixed ? window.start : Math.max(storedStart, Math.floor(window.start / MINUTE_MS) * MINUTE_MS)) : undefined
  // Round out the live boundary to keep the query stable as the live buffer rolls forward.
  const queryEnd = needsHistory ? Math.min(window.end, Math.ceil(liveStart / MINUTE_MS) * MINUTE_MS) : undefined
  const historyEnd = fixed || queryEnd === undefined ? queryEnd : Math.ceil(queryEnd / MINUTE_MS) * MINUTE_MS

  useEffect(() => {
    if (queryStart === undefined || historyEnd === undefined) return
    const cached = view.getState().history
    if (cached?.sourceKey === sourceKey && !cached.failed && cached.start === queryStart && cached.end === historyEnd) return
    const controller = new AbortController()
    const timer = globalThis.setTimeout(() => {
      const bucketMs = Math.max(1, Math.ceil((historyEnd - queryStart) / HISTORY_BUCKETS))
      api.deviceHistory({ keys: [...sources, ...gasKeys], startMs: queryStart, endMs: historyEnd, bucketMs, limit: 16050, includeLive: true }, controller.signal)
        .then(({ samples }) => {
          if (controller.signal.aborted) return
          view.setState({ history: { sourceKey, start: queryStart, end: historyEnd,
            samples: replayHistory(samples ?? {}, gasKeys, preferredDevices, queryStart, historyEnd) } })
        }).catch(() => {
          if (!controller.signal.aborted) view.setState({ history: { sourceKey, start: queryStart, end: historyEnd,
            samples: cached?.sourceKey === sourceKey ? cached.samples : [], failed: true } })
        })
    }, fixed ? 250 : 0)
    return () => { globalThis.clearTimeout(timer); controller.abort() }
  }, [sourceKey, sources, gasKeys, queryStart, historyEnd, preferredDevices, fixed, view])

  const archived = needsHistory && history?.sourceKey === sourceKey ? history : undefined
  const series = useMemo(() => ({
    ...live,
    start: live.start === null ? storedStart ?? null : Math.min(live.start, storedStart ?? live.start),
    samples: archived?.samples.length
      ? [...archived.samples.filter((sample) => sample.timestamp < (liveStart ?? Infinity)), ...live.samples]
      : live.samples,
  }), [live, storedStart, archived, liveStart])
  return { series, bounds, window, historyUnavailable: Boolean(archived?.failed || (oldest?.sourceKey === sourceKey && oldest.failed)) }
}

export function measurementPoints(series: MeasurementSeries, xAxis: MeasurementAxis, yAxis: MeasurementAxis, window?: MeasurementWindow) {
  const x: number[] = []
  const y: number[] = []
  if (series.start === null) return { x, y }
  function coordinate(sample: MeasurementSample, axis: MeasurementAxis) {
    if (axis === 'time') return (sample.timestamp - series.start!) / 1000
    const reading = sample.readings[axis]
    const latest = series.latest[axis]
    if (reading?.source === latest?.source && reading?.unit === latest?.unit) return reading?.value
  }
  let first = 0
  let last = series.samples.length
  if (window) {
    while (first < last) {
      const middle = Math.floor((first + last) / 2)
      if (series.samples[middle].timestamp < window.start) first = middle + 1
      else last = middle
    }
  }
  for (let index = first; index < series.samples.length; index += 1) {
    const sample = series.samples[index]
    if (window && sample.timestamp > window.end) break
    if (xAxis !== 'time' && yAxis !== 'time' && !sample.changed.includes(xAxis) && !sample.changed.includes(yAxis)) continue
    if (xAxis === 'time' && yAxis !== 'time' && !sample.changed.includes(yAxis)) continue
    if (yAxis === 'time' && xAxis !== 'time' && !sample.changed.includes(xAxis)) continue
    const xValue = coordinate(sample, xAxis)
    const yValue = coordinate(sample, yAxis)
    if (xValue !== undefined && yValue !== undefined) { x.push(xValue); y.push(yValue) }
  }
  return { x, y }
}

export function measurementAxisTitle(axis: MeasurementAxis, series: MeasurementSeries) {
  if (axis === 'time') return 'Time (s)'
  const unit = series.latest[axis]?.unit
  return unit && (axis === 'argon' || axis === 'nitrogen') ? `${MEASUREMENT_AXES[axis]} (${unit})` : MEASUREMENT_AXES[axis]
}
