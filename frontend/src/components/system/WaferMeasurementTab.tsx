import { useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { shallow } from 'zustand/shallow'
import { api } from '../../api/client'
import type { DeviceParamsMap, LayoutDecorationEntry, WaferMeasurementSession } from '../../api/types'
import { useAppStore } from '../../store/appStore'
import { useEditorStore } from '../../store/editorStore'
import { useCanvasDrag } from '../editor/useCanvasDrag'
import {
  configuredWaferSpots, gasFlowReadings, measurementSpots, parseValue, resolvePotentiostat, resolveWaferStorage, techniqueActionSupported,
  techniqueParameters, techniqueRows, waferConfigurationParameter, waferSourceOptions, waferSpotProtocol,
  type ConfiguredWaferSpot, type GasKind, type TechniqueRow,
} from './waferMeasurement'
import { TechniqueDetails } from './TechniqueDetails'
import { TechniqueEditor } from './TechniqueEditor'
import { GasFlowEditor } from './GasFlowEditor'
import { RemoveTechniqueDialog } from './RemoveTechniqueDialog'
import { AddSessionSpotDialog } from './AddSessionSpotDialog'
import { WaferIdSelect } from './WaferIdSelect'
import { WaferSessionUploadDialog } from './WaferSessionUploadDialog'
import { prepareSessionUpload, type SessionUploadSpot } from './waferSessionUpload'
import { fetchAndMergeLatestValuesOnce, resolveDeviceAddr, storageScanCommand } from './deviceUtils'
import '../../styles/wafer.css'

interface Props {
  decoration: LayoutDecorationEntry
  isConfigure: boolean
  onGeometryChange: (id: string, geo: { left: number; top: number; width?: number; height?: number }) => void
  onSaveSession: (existing: boolean) => Promise<string>
}

const EMPTY_DEVICES: DeviceParamsMap = {}
function spotGasFlows({ flowSource, flowUnit, argonFlow, nitrogenFlow }: WaferMeasurementSession) {
  return flowSource === 'spot' ? { flowSource, flowUnit, argonFlow, nitrogenFlow } : undefined
}

const WAFER_MODES = [
  { id: 'materials-library', label: 'Mode 1: Materials Library' },
  { id: 'uniform-deposition', label: 'Mode 2: Uniform Deposition' },
] as const
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 })
const WAFER_LEFT_EDGE = 45
const waferCutHalfHeight = Math.sqrt(142 ** 2 - (160 - WAFER_LEFT_EDGE) ** 2)
const WAFER_OUTLINE = `M ${WAFER_LEFT_EDGE} ${160 - waferCutHalfHeight} A 142 142 0 1 1 ${WAFER_LEFT_EDGE} ${160 + waferCutHalfHeight} Z`
const validDimension = (value: number | undefined) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 20

function waferProjection(spots: ConfiguredWaferSpot[]) {
  const xs = spots.map((spot) => spot.coordinatesMm.x)
  const ys = spots.map((spot) => spot.coordinatesMm.y)
  const xMin = Math.min(...xs), xMax = Math.max(...xs)
  const yMin = Math.min(...ys), yMax = Math.max(...ys)
  return { x: (xMin + xMax) / 2, y: (yMin + yMax) / 2, scale: 150 / Math.max(xMax - xMin, yMax - yMin, 1) }
}

export function WaferMeasurementTab({ decoration, isConfigure, onGeometryChange, onSaveSession }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const modeTabsRef = useRef<HTMLDivElement>(null)
  const graphicId = `wafer-${useId().replace(/:/g, '')}`
  const [mode, setMode] = useState<(typeof WAFER_MODES)[number]['id']>('materials-library')
  const allowsSpotConfiguration = mode === 'uniform-deposition'
  const [editing, setEditing] = useState<{ device: string; technique: TechniqueRow } | null>(null)
  const [removing, setRemoving] = useState<{ device: string; technique: TechniqueRow } | null>(null)
  const [editingGas, setEditingGas] = useState<{ gas: GasKind; device: string } | null>(null)
  const [flowMessage, setFlowMessage] = useState('')
  const [editMessage, setEditMessage] = useState('')
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)
  const [spotEditor, setSpotEditor] = useState<{
    preview: WaferMeasurementSession
    existingKey?: string
    overrideKey?: string
    storage?: { device: string; spot?: ConfiguredWaferSpot }
  } | null>(null)
  const [sessionMessage, setSessionMessage] = useState('')
  const [upload, setUpload] = useState<ReturnType<typeof prepareSessionUpload> | null>(null)
  const [uploadMessage, setUploadMessage] = useState('')
  const [scanPending, setScanPending] = useState(false)
  const [scanError, setScanError] = useState('')
  const devices = useAppStore((s) => s.deviceParams) ?? EMPTY_DEVICES
  const options = useMemo(() => waferSourceOptions(devices), [devices])
  const settings = decoration.waferMeasurement ?? {}
  const spotOverrides = settings.spotOverrides ?? {}
  const spotDevice = settings.spotDevice ?? options.spots[0] ?? ''
  const pairedStorage = spotDevice.replace(/sample_at_measurement_position$/, 'storage')
  const gasDevice = settings.gasDevice ?? options.gas[0] ?? ''
  const readings = useAppStore((s) => {
    const storageDevice = resolveWaferStorage(settings.storageDevice, pairedStorage, options.storage, devices, s.latestValues)
    const configurationParameter = waferConfigurationParameter(devices[storageDevice], s.latestValues, storageDevice)
    const waferConfigurationKey = configurationParameter ? `${storageDevice}.${configurationParameter}` : ''
    const potentiostatDevice = resolvePotentiostat(settings.potentiostatDevice, options.potentiostat, s.latestValues)
    const { queue, active, usesIds } = techniqueParameters(devices[potentiostatDevice], s.latestValues, potentiostatDevice)
    const queueKey = `${potentiostatDevice}.${queue}`
    const activeTechniqueKey = `${potentiostatDevice}.${active}`
    return {
      ...gasFlowReadings(devices, s.latestValues, gasDevice),
      currentSpot: s.latestValues[`${spotDevice}.value`]?.value,
      targetSpot: s.latestValues[`${spotDevice}.target`]?.value,
      waferConfiguration: s.latestValues[waferConfigurationKey],
      storageValue: s.latestValues[`${storageDevice}.value`]?.value,
      storageStatus: s.latestValues[`${storageDevice}.status`],
      storageDevice, waferConfigurationKey,
      potentiostatDevice, usesIds, queueKey, activeTechniqueKey,
      technique: s.latestValues[queueKey],
      activeTechnique: s.latestValues[activeTechniqueKey]?.value,
    }
  }, shallow)
  const { potentiostatDevice, usesIds, queueKey, activeTechniqueKey, storageDevice, waferConfigurationKey } = readings
  const potentiostat = devices[potentiostatDevice]
  const storageInfo = devices[storageDevice]
  const scanCommand = storageScanCommand(storageInfo?.commands)
  const spots = useMemo(() => measurementSpots(devices[spotDevice], [readings.currentSpot, readings.targetSpot]),
    [devices, spotDevice, readings.currentSpot, readings.targetSpot])
  const selectedId = useEditorStore((s) => s.selectedId)
  const setSelected = useEditorStore((s) => s.setSelected)
  const update = useEditorStore((s) => s.updateDecoration)
  const remove = useEditorStore((s) => s.removeDecoration)
  const patchSettings = (patch: Partial<NonNullable<LayoutDecorationEntry['waferMeasurement']>>) =>
    update(decoration.id, { waferMeasurement: { ...settings, ...patch } })
  const current = spots.find((spot) => spot.value === String(readings.currentSpot) || spot.label === readings.currentSpot)
  const configuration = useMemo(() => configuredWaferSpots(readings.waferConfiguration?.value), [readings.waferConfiguration?.value])
  const configuredSpots = (configuration ?? []).map(([id, spot]) => {
    const overrideKey = `${storageDevice}:${id}`
    return [id, { ...spot, overrideKey, gasFlows: spotOverrides[overrideKey]?.gasFlows }] as const
  })
  const layoutSpots = Object.entries(settings.sessions ?? {})
  const savedSpots = waferConfigurationKey ? [] : layoutSpots
  const layoutDrafts = waferConfigurationKey && allowsSpotConfiguration
    ? layoutSpots.filter(([, session]) => !session.storageLink) : []
  const sessionSpots = [...configuredSpots, ...savedSpots]
  const defaultSpots = waferConfigurationKey ? [] : spots.map((spot) => {
    const id = `position:${spot.label}`
    const overrideKey = `${spotDevice}:${id}`
    const override = spotOverrides[overrideKey]
    return { ...spot, id, overrideKey, spotLabel: override?.spotLabel ?? spot.label, techniqueConfig: override?.techniqueConfig }
  })
  const spotNames = [
    ...sessionSpots,
    ...defaultSpots.map((spot) => [spot.id, { waferId: spot.wafer, spotLabel: spot.spotLabel }] as const),
  ]
  const selectedSession = sessionSpots.find(([id]) => id === settings.selectedSessionSpot)?.[1]
  const scannedWafers = Array.isArray(readings.storageValue) ? Array.from(new Set(
    readings.storageValue.filter((id): id is string => typeof id === 'string' && !!id.trim()),
  )) : []
  const waferIds = Array.from(new Set([
    ...sessionSpots.flatMap(([, session]) => session.waferId ? [session.waferId] : []),
    ...scannedWafers,
    ...(!waferConfigurationKey ? spots.flatMap((spot) => spot.wafer ? [spot.wafer] : []) : []),
  ]))
  const preferredWafer = settings.selectedWaferId ?? spots.find((spot) => spot.value === settings.selectedSpot)?.wafer ?? current?.wafer
  const wafer = selectedSession?.waferId ?? (preferredWafer && waferIds.includes(preferredWafer) ? preferredWafer : waferIds[0])
  const selected = spots.find((spot) => spot.wafer === wafer && spot.value === settings.selectedSpot)
    ?? (current?.wafer === wafer ? current : undefined) ?? spots.find((spot) => spot.wafer === wafer)
  const dimensions = wafer ? settings.waferDimensionsMm?.[wafer] : undefined
  const lengthMm = validDimension(dimensions?.length)
  const widthMm = validDimension(dimensions?.width)
  const waferSpots = defaultSpots.filter((spot) => spot.wafer && spot.wafer === wafer)
    .sort((a, b) => a.spot.localeCompare(b.spot, undefined, { numeric: true }))
  const configuredForWafer = configuredSpots.filter(([, spot]) => spot.waferId === wafer)
  // Storage coordinates use the hardware origin. Fit their relative spacing inside the schematic.
  const projection = waferProjection(configuredForWafer.map(([, spot]) => spot))
  const config = useMemo(() => parseValue(readings.technique?.value), [readings.technique?.value])
  const techniques = useMemo(() => techniqueRows(config), [config])
  const queueUnavailable = config === undefined || config === null
  const techniqueFailed = (queueUnavailable && String(readings.technique?.state).toLowerCase().endsWith('error'))
    || (usesIds && !queueUnavailable && !Array.isArray(config))
  const techniqueMessage = !potentiostatDevice ? 'No potentiostat connected.'
    : techniqueFailed ? `Cannot read the potentiostat queue${readings.technique?.state_str ? ` (${readings.technique.state_str})` : '.'}`
    : queueUnavailable ? 'Waiting for potentiostat configuration…'
    : usesIds ? 'Potentiostat queue is empty.' : 'No techniques configured.'
  const waferConfigFailed = !!readings.waferConfiguration && !configuration
    && (String(readings.waferConfiguration.state).toLowerCase().endsWith('error') || !!readings.waferConfiguration.value)
  const storageState = readings.storageStatus?.state.toLowerCase()
  const scanning = scanPending || storageState?.endsWith('busy')
  const selectWafer = (id: string) => {
    const first = spots.find((spot) => spot.wafer === id)
    patchSettings({ selectedWaferId: id, selectedSpot: first?.value, selectedSessionSpot: undefined })
    setCursor(null)
  }
  const scanStorage = async () => {
    if (!scanCommand || scanning) return
    setScanPending(true)
    setScanError('')
    try {
      const addr = await resolveDeviceAddr(storageDevice)
      const module = storageInfo?.module_name ?? storageInfo?.original_name
      if (!addr || !module) throw new Error('Cannot resolve the storage module address.')
      const target = `${module}:${scanCommand}`
      const result = await api.sendRawRequest(addr, `do ${target}`)
      const [, action, specifier, payload] = String(result.response ?? '').trim().match(/^(\S+)\s+(\S+)(?:\s+(.+))?$/s) ?? []
      if (result.status !== 'sent' || action !== 'done' || specifier !== target) {
        const error = parseValue(payload)
        const detail = Array.isArray(error) && typeof error[1] === 'string' ? error[1] : undefined
        throw new Error(detail || 'The storage module did not confirm the scan request.')
      }
      await fetchAndMergeLatestValuesOnce().catch(() => undefined)
    } catch (error) {
      setScanError(error instanceof Error ? error.message : String(error))
    } finally {
      setScanPending(false)
    }
  }
  const selectMode = (nextMode: typeof mode) => {
    setMode(nextMode)
    setSpotEditor(null)
  }
  const handleModeKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = 1 - index
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = WAFER_MODES.length - 1
    else return
    event.preventDefault()
    selectMode(WAFER_MODES[next].id)
    modeTabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
  }
  const waferPoint = (svg: SVGSVGElement, clientX: number, clientY: number) => {
    const matrix = svg.getScreenCTM()
    if (!matrix) return null
    const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse())
    const x = (point.x - 160) / 142, y = (160 - point.y) / 142
    return point.x >= WAFER_LEFT_EDGE && x * x + y * y <= 1 ? { x, y } : null
  }
  const openSavedSpot = (id: string, session: WaferMeasurementSession) => {
    setSessionMessage('')
    patchSettings({ selectedSessionSpot: id })
    const preview = structuredClone(session)
    if (waferConfigurationKey && session.coordinatesMm) {
      const { x, y } = session.coordinatesMm
      const dimensions = session.waferId ? settings.waferDimensionsMm?.[session.waferId] : undefined
      const coordinates = storageCoordinates(2 * x / validDimension(dimensions?.length), 2 * y / validDimension(dimensions?.width), session.waferId)
      if (coordinates) {
        preview.coordinatesMm = coordinates
        preview.positionSource = 'storage'
      }
    }
    setSpotEditor({ preview, existingKey: id, storage: waferConfigurationKey ? { device: storageDevice } : undefined })
  }
  const captureSpot = (position: Pick<WaferMeasurementSession, 'spotLabel' | 'waferId' | 'coordinatesMm' | 'positionSource'>,
    techniqueConfig?: unknown, overrideKey?: string): WaferMeasurementSession => {
    const latest = useAppStore.getState().latestValues
    const targets = gasFlowReadings(devices, latest, gasDevice, 'target')
    const targetAvailable = targets.argon !== null && targets.nitrogen !== null
    const flows = targetAvailable ? targets : gasFlowReadings(devices, latest, gasDevice)
    return {
      ...position, capturedAt: new Date().toISOString(), flowSource: targetAvailable ? 'target' : 'measured',
      argonFlow: flows.argon, nitrogenFlow: flows.nitrogen, flowUnit: flows.unit,
      ...(overrideKey && spotOverrides[overrideKey]?.gasFlows),
      techniqueConfig: structuredClone(techniqueConfig === undefined ? parseValue(latest[queueKey]?.value) ?? null : techniqueConfig),
      activeTechnique: String(latest[activeTechniqueKey]?.value ?? ''),
      sources: { spotDevice, gasDevice, potentiostatDevice },
    }
  }
  const previewUpload = () => {
    const snapshot = sessionSpots.map(([id, spot]): SessionUploadSpot => {
      if (!('overrideKey' in spot)) return { id, session: structuredClone(spot) }
      const { spotLabel, waferId, coordinatesMm, techniqueConfig, deviceLabel, position } = spot
      return {
        id,
        session: captureSpot({ spotLabel, waferId, coordinatesMm, positionSource: 'storage' }, techniqueConfig, spot.overrideKey),
        storage: { deviceLabel, position },
      }
    })
    setUploadMessage('')
    setUpload(prepareSessionUpload(snapshot))
  }
  const openConfiguredSpot = (id: string, spot: typeof configuredSpots[number][1]) => {
    setSessionMessage('')
    patchSettings({ selectedSessionSpot: id, selectedWaferId: spot.waferId })
    const { spotLabel, waferId, coordinatesMm, techniqueConfig, overrideKey } = spot
    setSpotEditor({ preview: captureSpot({ spotLabel, waferId, coordinatesMm, positionSource: 'storage' }, techniqueConfig, overrideKey),
      existingKey: id, overrideKey, storage: { device: storageDevice, spot } })
  }
  const schematicCoordinates = (x: number, y: number) => ({
    x: Math.round(x * lengthMm / 2 * 1000) / 1000 || 0, y: Math.round(y * widthMm / 2 * 1000) / 1000 || 0,
  })
  const storageCoordinates = (x: number, y: number, waferId?: string) => {
    const points = (configuration ?? []).flatMap(([, spot]) => spot.waferId === waferId ? [spot] : [])
    if (!points.length) return undefined
    const { x: centreX, y: centreY, scale } = waferProjection(points)
    const deviceX = Math.round((centreX + x * 142 / scale) * 1000) / 1000
    const deviceY = Math.round((centreY + y * 142 / scale) * 1000) / 1000
    const distance = (point: ConfiguredWaferSpot) => Math.hypot(point.coordinatesMm.x - deviceX, point.coordinatesMm.y - deviceY)
    const nearest = points.reduce((best, point) => distance(point) < distance(best) ? point : best)
    return { x: deviceX, y: deviceY, z: nearest.coordinatesMm.z }
  }
  const openDefaultSpot = (spot: typeof defaultSpots[number], x: number) => {
    setSessionMessage('')
    patchSettings({ selectedSpot: spot.value, selectedSessionSpot: undefined })
    const preview = captureSpot({ spotLabel: spot.spotLabel, waferId: spot.wafer ?? undefined,
      coordinatesMm: schematicCoordinates((x - 160) / 142, 0), positionSource: 'schematic' }, spot.techniqueConfig, spot.overrideKey)
    setSpotEditor({ preview, existingKey: spot.id, overrideKey: spot.overrideKey })
  }
  const openSpotWindow = (x: number, y: number) => {
    if (!allowsSpotConfiguration || !wafer) return
    const coordinatesMm = schematicCoordinates(x, y)
    const existing = savedSpots.find(([, entry]) => entry.waferId === wafer && entry.coordinatesMm
      && Math.abs(entry.coordinatesMm.x - coordinatesMm.x) < 0.001 && Math.abs(entry.coordinatesMm.y - coordinatesMm.y) < 0.001)
    if (existing) {
      openSavedSpot(...existing)
      return
    }
    setSessionMessage('')
    const names = spotNames.filter(([, entry]) => entry.waferId === wafer).map(([, entry]) => entry.spotLabel.toLowerCase())
    let index = names.length + 1
    while (names.includes(`spot ${index}`)) index += 1
    if (waferConfigurationKey) {
      const coordinatesMm = storageCoordinates(x, y, wafer)
      if (!coordinatesMm) {
        setSessionMessage('Wait for the sample changer configuration before adding a spot.')
        return
      }
      setSpotEditor({ preview: captureSpot({ spotLabel: `Spot ${index}`, waferId: wafer, coordinatesMm, positionSource: 'storage' }),
        storage: { device: storageDevice } })
    } else {
      setSpotEditor({ preview: captureSpot({ spotLabel: `Spot ${index}`, waferId: wafer, coordinatesMm, positionSource: 'clicked' }) })
    }
  }
  const saveStorageSpot = async (session: WaferMeasurementSession, draft: NonNullable<typeof spotEditor>) => {
    const target = draft.storage
    if (!target || target.device !== storageDevice) throw new Error('The sample changer changed while this spot was open. Reopen it to retry.')
    const waferId = session.waferId
    if (!waferId) throw new Error('A wafer ID is required to save this spot to the sample changer.')
    const source = target.spot
    const coordinates = session.coordinatesMm
    if (!source && (session.positionSource !== 'storage' || coordinates?.z === undefined)) {
      throw new Error('Sample changer X, Y, and Z coordinates are required for a new spot.')
    }

    const label = !source || session.spotLabel !== source.spotLabel ? session.spotLabel : undefined
    const protocol = waferSpotProtocol(session.techniqueConfig)
    const changedProtocol = !source || JSON.stringify(protocol) !== JSON.stringify(waferSpotProtocol(source.techniqueConfig))
    let position: string
    if (!source || label !== undefined || changedProtocol) {
      const before = useAppStore.getState().latestValues
      const saved = await api.writeWaferSpot({
        device: target.device, wafer_id: waferId, position: source?.position, label,
        measurement_protocol: changedProtocol ? protocol : undefined,
        coordinates: !source && coordinates?.z !== undefined ? { ...coordinates, z: coordinates.z } : undefined,
        expected: source ? {
          label: label === undefined ? undefined : source.spotLabel,
          measurement_protocol: changedProtocol ? source.techniqueConfig : undefined,
        } : undefined,
      })
      const previousReading = before[waferConfigurationKey]
      useAppStore.getState().mergeLatestValues({ [waferConfigurationKey]: {
        ...(previousReading ?? { unit: '', state: 'State.OK', state_str: '' }), value: saved.configuration,
      } }, before)
      position = saved.position
    } else {
      if (!configuration?.some(([, spot]) => spot.deviceLabel === source.deviceLabel)) {
        throw new Error('This measurement spot is no longer available. Reopen the wafer to retry.')
      }
      position = source.position
    }

    const editor = useEditorStore.getState()
    const currentSettings = editor.decorations.find((entry) => entry.id === decoration.id)?.waferMeasurement ?? {}
    const sessions = { ...currentSettings.sessions }
    const overrides = { ...currentSettings.spotOverrides }
    const legacy = draft.existingKey ? sessions[draft.existingKey] : undefined
    const sessionId = `storage:${waferId}_${position}`
    const overrideKey = `${target.device}:${sessionId}`
    const gasFlows = spotGasFlows(session)
    const updateOverrides = !!gasFlows || !!overrides[overrideKey]
    if (legacy && draft.existingKey) {
      sessions[draft.existingKey] = { ...legacy, storageLink: { device: target.device, position } }
    }
    if (gasFlows) overrides[overrideKey] = { gasFlows }
    else delete overrides[overrideKey]
    editor.updateDecoration(decoration.id, { waferMeasurement: {
      ...currentSettings, selectedWaferId: waferId, selectedSessionSpot: sessionId,
      ...(legacy && { sessions }), ...(updateOverrides && { spotOverrides: overrides }),
    } })
    const message = legacy || updateOverrides ? await onSaveSession(!!draft.existingKey)
      : 'Spot saved to the sample changer wafer configuration.'
    setSpotEditor(null)
    setSessionMessage(message)
  }
  const saveSessionSpot = async (session: WaferMeasurementSession) => {
    if (spotEditor?.storage) {
      await saveStorageSpot(session, spotEditor)
      return
    }
    const editor = useEditorStore.getState()
    const currentSettings = editor.decorations.find((entry) => entry.id === decoration.id)?.waferMeasurement ?? {}
    const sessions = currentSettings.sessions ?? {}
    const existingKey = spotEditor?.existingKey
    if (spotEditor?.overrideKey) {
      const { preview, overrideKey } = spotEditor
      const overrides = currentSettings.spotOverrides ?? {}
      const entry = { ...overrides[overrideKey] }
      const gasFlows = spotGasFlows(session)
      if (gasFlows) entry.gasFlows = gasFlows
      if (session.spotLabel !== preview.spotLabel) entry.spotLabel = session.spotLabel
      if (session.techniqueConfig !== preview.techniqueConfig) entry.techniqueConfig = session.techniqueConfig
      editor.updateDecoration(decoration.id, { waferMeasurement: { ...currentSettings, spotOverrides: { ...overrides, [overrideKey]: entry } } })
    } else {
      if (existingKey && !sessions[existingKey]) throw new Error('This spot is no longer in the measurement session.')
      if (!existingKey && Object.values(sessions).some((entry) => entry.waferId === session.waferId && entry.coordinatesMm
        && entry.coordinatesMm.x === session.coordinatesMm?.x && entry.coordinatesMm.y === session.coordinatesMm?.y)) {
        throw new Error('This spot is already in the measurement session.')
      }
      const id = existingKey ?? `custom:${crypto.randomUUID()}`
      editor.updateDecoration(decoration.id, { waferMeasurement: { ...currentSettings, selectedSessionSpot: id, sessions: { ...sessions, [id]: session } } })
    }
    const message = await onSaveSession(!!existingKey)
    setSpotEditor(null)
    setSessionMessage(message)
  }
  const geometry = {
    left: parseFloat(decoration.left) || 0, top: parseFloat(decoration.top) || 0,
    width: parseFloat(decoration.width) || 780, height: parseFloat(decoration.height) || 640,
  }
  useCanvasDrag(ref, {
    enabled: isConfigure, minWidth: 620, minHeight: 430,
    onDragEnd: (geo) => {
      update(decoration.id, { left: `${geo.left}px`, top: `${geo.top}px` })
      onGeometryChange(decoration.id, geo)
    },
    onResizeEnd: (geo) => {
      update(decoration.id, { width: `${geo.width}px`, height: `${geo.height}px` })
      onGeometryChange(decoration.id, geo)
    },
  })
  const flow = (value: number | null) => value === null ? 'Unavailable' : `${number.format(value)} ${readings.unit}`.trim()
  const dimensionInput = (key: 'length' | 'width', label: string, value: number) => (
    <label>{label} (mm)<input type="number" aria-label={`Wafer ${key} (mm)`} min="0.001" step="any" disabled={!wafer}
      value={value} onChange={(event) => {
        const next = event.currentTarget.valueAsNumber
        if (!wafer || !Number.isFinite(next) || next <= 0) return
        patchSettings({ waferDimensionsMm: {
          ...settings.waferDimensionsMm,
          [wafer]: { length: lengthMm, width: widthMm, [key]: next },
        } })
      }} /></label>
  )

  return (
    <div ref={ref} id={decoration.id} data-type="wafer_measurement_tab" aria-label="Wafer measurement tab"
      className={`deco-box wafer-measurement-tab${isConfigure ? ' configure-layout' : ''}${selectedId === decoration.id ? ' selected' : ''}`}
      style={{ position: 'absolute', ...geometry }}
      onMouseDown={() => { if (isConfigure) setSelected(decoration.id) }}>
      <header className="wafer-header">
        <h3>Wafer measurement</h3>
        <WaferIdSelect wafers={waferIds} value={wafer} onChange={selectWafer} />
        <button type="button" className="wafer-scan-button" disabled={!scanCommand || scanning}
          title={scanCommand ? undefined : 'No storage module with a scan command is available'}
          onClick={() => void scanStorage()}>Scan wafer sample</button>
        {isConfigure && <button type="button" className="wafer-remove" aria-label="Remove wafer measurement tab" onClick={() => remove(decoration.id)}>×</button>}
      </header>
      {scanCommand && <section className="wafer-scanned control-section" aria-labelledby={`${graphicId}-scanned`}>
        <h4 id={`${graphicId}-scanned`}>Scanned wafers</h4>
        {scanning && <p role="status">Scanning storage…</p>}
        {!scanning && (scanError || storageState?.endsWith('error')) && <p role="alert">
          {scanError || readings.storageStatus?.state_str || 'The storage module reported a scan error.'}
        </p>}
        {scannedWafers.length > 0 ? <ul>
          {scannedWafers.map((id) => <li key={id}><button type="button" className="wafer-details-button"
            aria-pressed={wafer === id} onClick={() => selectWafer(id)}>{id}</button></li>)}
        </ul> : !scanning && <p>{Array.isArray(readings.storageValue) ? 'No scanned wafers.' : 'Waiting for storage readings…'}</p>}
      </section>}
      <div ref={modeTabsRef} className="wafer-mode-tabs control-section" role="tablist" aria-label="Wafer measurement mode">
        {WAFER_MODES.map(({ id, label }, index) => (
          <button key={id} id={`${graphicId}-${id}`} type="button" role="tab"
            aria-controls={`${graphicId}-mode-panel`} aria-selected={mode === id} tabIndex={mode === id ? 0 : -1}
            onClick={() => selectMode(id)} onKeyDown={(event) => handleModeKeyDown(event, index)}>
            {label}
          </button>
        ))}
      </div>
      <div className="wafer-body control-section" role="tabpanel" id={`${graphicId}-mode-panel`} aria-labelledby={`${graphicId}-${mode}`}>
        <section className="wafer-session" aria-label="Measurement session">
          <div className="wafer-section-title"><h4>Measurement session</h4><span className="wafer-live">Live</span></div>
          <div className="wafer-flow-grid">
            <div><div className="wafer-flow-heading"><span>Argon flow</span>
              <button type="button" className="wafer-details-button" aria-label="Edit Argon flow" disabled={!gasDevice}
                onClick={() => { setFlowMessage(''); setEditingGas({ gas: 'argon', device: gasDevice }) }}>Edit</button></div>
              <output aria-label="Argon flow">{flow(readings.argon)}</output></div>
            <div><div className="wafer-flow-heading"><span>N₂ flow</span>
              <button type="button" className="wafer-details-button" aria-label="Edit N2 flow" disabled={!gasDevice}
                onClick={() => { setFlowMessage(''); setEditingGas({ gas: 'nitrogen', device: gasDevice }) }}>Edit</button></div>
              <output aria-label="N2 flow">{flow(readings.nitrogen)}</output></div>
          </div>
          {flowMessage && <p className="wafer-save-message" role="status" aria-label="Gas flow edit status">{flowMessage}</p>}
          <h4>Technique configuration</h4>
          {potentiostatDevice && <p>Potentiostat · {potentiostatDevice}</p>}
          {typeof readings.activeTechnique === 'string' && readings.activeTechnique && <p>Active technique · {readings.activeTechnique}</p>}
          {!techniqueFailed && techniques.length ? <div className="wafer-technique"><table aria-label="Technique configuration">
            <thead><tr><th scope="col">Technique number</th><th scope="col">Name</th><th scope="col">Detailed config</th></tr></thead>
            <tbody>{techniques.map((technique) => <tr key={technique.id ?? technique.queueIndex}>
              <td>{technique.number}</td><td>{technique.name}</td>
              <td><div className="wafer-technique-actions"><TechniqueDetails technique={technique} />
                {(!usesIds || technique.id) && <>
                  <button type="button" className="wafer-details-button" aria-label={`Edit technique ${technique.number} ${technique.name}`}
                    disabled={!techniqueActionSupported(potentiostat, 'edit')}
                    onClick={() => { setEditMessage(''); setEditing({ device: potentiostatDevice, technique }) }}>Edit</button>
                  <button type="button" className="wafer-details-button wafer-remove-technique-button" aria-label={`Remove technique ${technique.number} ${technique.name}`}
                    disabled={!techniqueActionSupported(potentiostat, 'remove') || technique.state === 'running' || technique.state === 'held'}
                    onClick={() => { setEditMessage(''); setRemoving({ device: potentiostatDevice, technique }) }}>Remove</button>
                </>}
              </div></td>
            </tr>)}</tbody>
          </table></div>
            : <p className="wafer-empty" role={techniqueFailed ? 'alert' : 'status'}>{techniqueMessage}</p>}
          {!gasDevice && <p className="wafer-empty">No gas flow group connected.</p>}
          {editMessage && <p className="wafer-save-message" role="status" aria-label="Technique edit status">{editMessage}</p>}
          <section className="wafer-session-spots" aria-label="Measurement session spots">
            <h4>Session spots ({sessionSpots.length})</h4>
            {waferConfigurationKey && !configuration && <p className="wafer-empty" role={waferConfigFailed ? 'alert' : 'status'}>
              {waferConfigFailed ? 'Cannot read the sample changer wafer configuration.' : 'Waiting for the sample changer wafer configuration…'}</p>}
            {!sessionSpots.length && (!waferConfigurationKey || configuration) && <p className="wafer-empty">
              {allowsSpotConfiguration && wafer ? 'Click the wafer to add a measurement spot.' : 'No session spots yet.'}</p>}
            <ol>{sessionSpots.map(([id, session]) => <li key={id}>
              <button type="button" className="wafer-session-spot-name" aria-pressed={settings.selectedSessionSpot === id}
                aria-haspopup="dialog" onClick={() => {
                if ('overrideKey' in session) openConfiguredSpot(id, session)
                else openSavedSpot(id, session)
              }}>{session.spotLabel}</button>
              <span>{session.waferId ?? session.spotLabel.match(/^(.*?)_measurement_/)?.[1] ?? 'Wafer'}</span>
              {session.coordinatesMm && <small>X: {number.format(session.coordinatesMm.x)} mm · Y: {number.format(session.coordinatesMm.y)} mm
                {session.coordinatesMm.z !== undefined && ` · Z: ${number.format(session.coordinatesMm.z)} mm`}</small>}
              {'overrideKey' in session && session.gasFlows && <small>Ar: {session.gasFlows.argonFlow} · N₂: {session.gasFlows.nitrogenFlow} {session.gasFlows.flowUnit}</small>}
              {'argonFlow' in session && <small>Ar: {session.argonFlow === null ? 'Unavailable' : number.format(session.argonFlow)} · N₂: {session.nitrogenFlow === null ? 'Unavailable' : number.format(session.nitrogenFlow)} {session.flowUnit}</small>}
              {session.techniqueConfig != null && <details><summary>{'overrideKey' in session ? 'Measurement protocol' : 'Saved technique settings'}</summary>
                <pre>{JSON.stringify(session.techniqueConfig, null, 2)}</pre></details>}
            </li>)}</ol>
            {sessionMessage && <p role="status" aria-label="Session spot status" className="wafer-save-message">{sessionMessage}</p>}
          </section>
          {layoutDrafts.length > 0 && <section className="wafer-session-spots" aria-label="Layout spot drafts">
            <h4>Layout spot drafts</h4>
            <ol>{layoutDrafts.map(([id, session]) => <li key={id}>
              <button type="button" className="wafer-session-spot-name" aria-haspopup="dialog"
                onClick={() => openSavedSpot(id, session)}>{session.spotLabel}</button>
              {session.waferId && <span>{session.waferId}</span>}
            </li>)}</ol>
          </section>}
        </section>
        <section className="wafer-map control-section" aria-label="Wafer map">
          <h4>{wafer?.replace(/_/g, ' ') ?? 'Wafer'}</h4>
          {(!waferConfigurationKey || allowsSpotConfiguration) && <div className="wafer-dimensions" role="group" aria-label="Wafer dimensions">
            {dimensionInput('length', 'Length', lengthMm)}
            <span aria-hidden="true">×</span>
            {dimensionInput('width', 'Width', widthMm)}
          </div>}
          <svg viewBox="0 0 320 320" role="group" aria-label="Wafer measurement spots"
            onClick={(event) => { const point = waferPoint(event.currentTarget, event.clientX, event.clientY); if (point) openSpotWindow(point.x, point.y) }}
            onPointerMove={(event) => {
              if (!waferConfigurationKey || allowsSpotConfiguration) setCursor(waferPoint(event.currentTarget, event.clientX, event.clientY))
            }} onPointerLeave={() => setCursor(null)}>
            <defs>
              <radialGradient id={`${graphicId}-fill`} cx="35%" cy="30%" r="75%"><stop offset="0" stopColor="#edf6fc" /><stop offset="1" stopColor="#c0d3e2" /></radialGradient>
              <clipPath id={`${graphicId}-clip`}><path d={WAFER_OUTLINE} /></clipPath>
            </defs>
            <path d={WAFER_OUTLINE} fill={`url(#${graphicId}-fill)`} stroke="#7e9ab1" strokeWidth="2" />
            <g clipPath={`url(#${graphicId}-clip)`} stroke="#a4bacb" strokeWidth="0.5" opacity="0.45">
              {[40, 80, 120, 160, 200, 240, 280].map((n) => <g key={n}><path d={`M ${n} 0 V 320`} /><path d={`M 0 ${n} H 320`} /></g>)}
            </g>
            {waferSpots.map((spot, index) => {
              const x = waferSpots.length < 2 ? 160 : 70 + 180 * index / (waferSpots.length - 1)
              const y = 160
              const active = !settings.selectedSessionSpot && selected?.value === spot.value
              const atPosition = current?.value === spot.value
              return <g key={spot.value} role="button" tabIndex={0} aria-label={spot.spotLabel} aria-pressed={active} aria-haspopup="dialog"
                className={`wafer-spot${active ? ' is-selected' : ''}${atPosition ? ' is-current' : ''}`}
                transform={`translate(${x}, ${y})`} onClick={(event) => { event.stopPropagation(); openDefaultSpot(spot, x) }}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDefaultSpot(spot, x) } }}>
                <title>{spot.spotLabel}{atPosition ? ' · Current position' : ''}</title>
                <circle className="wafer-spot-hit" r="12" />
                <circle className="wafer-spot-dot" r="2" />
              </g>
            })}
            {configuredForWafer.map(([id, spot]) => {
              const x = 160 + (spot.coordinatesMm.x - projection.x) * projection.scale
              const y = 160 - (spot.coordinatesMm.y - projection.y) * projection.scale
              const active = settings.selectedSessionSpot === id
              const atPosition = spot.deviceLabel === readings.currentSpot || spot.deviceLabel === current?.label
              const open = () => openConfiguredSpot(id, spot)
              return <g key={id} role="button" tabIndex={0} aria-label={`Session spot ${spot.spotLabel}`} aria-pressed={active} aria-haspopup="dialog"
                className={`wafer-spot wafer-session-spot${active ? ' is-selected' : ''}${atPosition ? ' is-current' : ''}`} transform={`translate(${x}, ${y})`}
                onClick={(event) => { event.stopPropagation(); open() }}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open() } }}>
                <title>{spot.spotLabel}{atPosition ? ' · Current position' : ''}</title>
                <circle className="wafer-spot-hit" r="12" /><circle className="wafer-spot-dot" r="3" />
              </g>
            })}
            {savedSpots.map(([id, session]) => {
              if (session.waferId !== wafer || !session.coordinatesMm) return null
              const point = { x: session.coordinatesMm.x / (lengthMm / 2), y: session.coordinatesMm.y / (widthMm / 2) }
              const x = 160 + point.x * 142, y = 160 - point.y * 142
              if (x < WAFER_LEFT_EDGE || point.x * point.x + point.y * point.y > 1) return null
              return <g key={id} role="button" tabIndex={0} aria-label={`Session spot ${session.spotLabel}`} aria-pressed={settings.selectedSessionSpot === id} aria-haspopup="dialog"
                className={`wafer-spot wafer-session-spot${settings.selectedSessionSpot === id ? ' is-selected' : ''}`} transform={`translate(${x}, ${y})`}
                onClick={(event) => { event.stopPropagation(); openSavedSpot(id, session) }}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openSavedSpot(id, session) } }}>
                <title>{session.spotLabel}</title><circle className="wafer-spot-hit" r="12" /><circle className="wafer-spot-dot" r="3" />
              </g>
            })}
          </svg>
          {(!waferConfigurationKey || allowsSpotConfiguration) && <><output className="wafer-coordinates" aria-label="Cursor coordinates">{cursor
              ? `X: ${number.format(Math.abs(cursor.x * lengthMm / 2) < 0.0005 ? 0 : cursor.x * lengthMm / 2)} mm · Y: ${number.format(Math.abs(cursor.y * widthMm / 2) < 0.0005 ? 0 : cursor.y * widthMm / 2)} mm`
              : 'Move the pointer over the wafer'}</output>
          <small>Cursor coordinates in mm from the wafer centre · +X right, +Y up</small></>}
          {!waferSpots.length && !sessionSpots.some(([, spot]) => spot.waferId === wafer) && <p className="wafer-empty">No measurement spots available.</p>}
          <div className="wafer-legend"><span><i className="wafer-legend-selected" />Selected</span><span><i className="wafer-legend-current" />Live spot</span><span><i className="wafer-legend-session" />In session</span></div>
          <small>{waferConfigurationKey ? 'Schematic wafer map · Configured positions scaled to fit' : `Schematic wafer map · ${waferSpots.length} default spots`}
            {' · '}{sessionSpots.filter(([, session]) => session.waferId === wafer && session.coordinatesMm).length} session spots</small>
        </section>
      </div>
      <footer className="wafer-upload-footer">
        <p role="status">{uploadMessage}</p>
        <button type="button" className="wafer-scan-button" aria-haspopup="dialog" disabled={!sessionSpots.length}
          onClick={previewUpload}>Confirm and upload measurement session to Bluesky</button>
      </footer>
      {isConfigure && <div className="resize-handle" title="Resize wafer measurement tab" />}
      {upload && <WaferSessionUploadDialog upload={upload} modeLabel={WAFER_MODES.find(({ id }) => id === mode)!.label}
        onClose={() => setUpload(null)} onUploaded={(message) => { setUpload(null); setUploadMessage(message) }} />}
      {editing && <TechniqueEditor device={editing.device} technique={editing.technique} onClose={() => setEditing(null)}
        onSaved={() => { setEditing(null); setEditMessage('Technique parameters saved to the potentiostat queue.') }} />}
      {editingGas && <GasFlowEditor device={editingGas.device} gas={editingGas.gas} onClose={() => setEditingGas(null)}
        onSaved={() => { setFlowMessage(`${editingGas.gas === 'argon' ? 'Argon' : 'N₂'} target flow updated. Measured flow updates as the gas controller responds.`); setEditingGas(null) }} />}
      {removing && <RemoveTechniqueDialog device={removing.device} technique={removing.technique} onClose={() => setRemoving(null)}
        onRemoved={() => { setRemoving(null); setEditMessage('Technique removed from the potentiostat queue.') }} />}
      {spotEditor && <AddSessionSpotDialog preview={spotEditor.preview} existing={!!spotEditor.existingKey} potentiostatDevice={potentiostatDevice}
        editCoordinates={spotEditor.preview.positionSource === 'storage' && !spotEditor.storage?.spot}
        names={spotNames.filter(([id, session]) => id !== spotEditor.existingKey && session.waferId === spotEditor.preview.waferId)
          .map(([, session]) => session.spotLabel)}
        onClose={() => setSpotEditor(null)} onSave={saveSessionSpot} />}
    </div>
  )
}
