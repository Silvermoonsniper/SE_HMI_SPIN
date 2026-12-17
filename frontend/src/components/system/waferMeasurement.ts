import { api } from '../../api/client'
import type { DeviceInfo, DeviceParamsMap, LatestValue, LatestValues, ParamDataInfo } from '../../api/types'
import { useAppStore } from '../../store/appStore'
import { getParamInfoMap, resolveDeviceAddr, storageScanCommand } from './deviceUtils'

export interface MeasurementSpot {
  label: string
  value: string
  wafer: string | null
  spot: string
}

export function parameterInfo(info: DeviceInfo | undefined, param: string) {
  return getParamInfoMap(info)[param] ?? info?.accessibles?.[param]
}

function accessibleName(info: DeviceInfo | undefined, name: string) {
  return [`_${name}`, name].find((param) => info?.all_params?.includes(param)
    || info?.commands?.includes(param) || !!parameterInfo(info, param))
}

export function waferConfigurationParameter(info: DeviceInfo | undefined, values?: LatestValues, device = '') {
  return ['_wafer_configuration', 'wafer_configuration'].find((name) => values?.[`${device}.${name}`] !== undefined)
    ?? accessibleName(info, 'wafer_configuration')
}

export function resolveWaferStorage(preferred: string | undefined, paired: string, described: string[], devices: DeviceParamsMap, values: LatestValues) {
  if (preferred !== undefined) return preferred
  const hasConfiguration = (device: string) => !!waferConfigurationParameter(devices[device], values, device)
  if (paired && (described.includes(paired) || hasConfiguration(paired))) return paired
  const withReading = described.find((device) => waferConfigurationParameter(undefined, values, device))
  if (withReading) return withReading
  for (const key of Object.keys(values)) {
    const device = key.match(/^(.+)\._?wafer_configuration$/)?.[1]
    if (device) return device
  }
  return described[0] ?? ''
}

export function techniqueParameters(info: DeviceInfo | undefined, values?: LatestValues, device = '') {
  const parameter = (name: string) => [`_${name}`, name].find((param) => values?.[`${device}.${param}`] !== undefined)
    ?? accessibleName(info, name)
  const queue = parameter('queue')
  return queue
    ? { queue, active: parameter('current_technique'), usesIds: true }
    : { queue: parameter('technique_config'), active: parameter('active_technique'), usesIds: false }
}

export function resolvePotentiostat(preferred: string | undefined, described: string[], values: LatestValues) {
  const has = (device: string, param: string) => !!(values[`${device}._${param}`] ?? values[`${device}.${param}`])
  const hasPotentiostatQueue = (device: string) => has(device, 'technique_config') || (has(device, 'queue')
    && (described.includes(device) || has(device, 'current_technique') || /potentiostat|biologic/i.test(device)))
  if (preferred && described.includes(preferred)) return preferred
  if (preferred && hasPotentiostatQueue(preferred)) return preferred
  const describedWithReadings = described.find(hasPotentiostatQueue)
  if (describedWithReadings) return describedWithReadings
  for (const key of Object.keys(values)) {
    const device = key.match(/^(.+)\._?(?:queue|technique_config)$/)?.[1]
    if (device && hasPotentiostatQueue(device)) return device
  }
  return described[0] ?? ''
}

export function measurementSpots(info: DeviceInfo | undefined, livePositions: unknown[] = []): MeasurementSpot[] {
  const data = parameterInfo(info, 'target')?.datainfo ?? parameterInfo(info, 'value')?.datainfo
  const entries: Array<readonly [string, string | number]> = data?.type !== 'enum' || !data.members ? [] : Array.isArray(data.members)
    ? data.members.map((label, index) => [label, index] as const)
    : Object.entries(data.members)
  if (data?.type === 'string') {
    for (const label of livePositions) {
      if (typeof label === 'string' && /_measurement_(position|spot)_/i.test(label) && !entries.some(([name]) => name === label)) {
        entries.push([label, label])
      }
    }
  }
  return entries.map(([label, value]) => {
    const match = label.match(/^(.*?)_measurement_(?:position|spot)_(.+)$/i)
    return { label, value: String(value), wafer: match?.[1] || null, spot: match?.[2] || label }
  })
}

export function waferSourceOptions(devices: DeviceParamsMap) {
  const entries = Object.entries(devices)
  return {
    spots: entries.filter(([name, info]) => measurementSpots(info).some((spot) =>
      /measurement_(position|spot)/i.test(spot.label),
    ) || (/measurement.*(position|spot)|wafer/i.test(`${name} ${info.module_name ?? ''} ${info.original_name ?? ''}`)
      && (parameterInfo(info, 'target')?.datainfo?.type === 'string' || measurementSpots(info).length > 0))).map(([name]) => name),
    storage: entries.filter(([, info]) => (info.module_name ?? info.original_name) === 'storage'
      && (waferConfigurationParameter(info) || storageScanCommand(info.commands)))
      .sort(([, a], [, b]) => Number(!!waferConfigurationParameter(b)) - Number(!!waferConfigurationParameter(a)))
      .map(([name]) => name),
    gas: entries.filter(([, info]) => {
      const members = parameterInfo(info, 'value')?.datainfo?.members
      return members && !Array.isArray(members) && 'gas_list' in members && 'composition' in members && 'total_flow' in members
    }).map(([name]) => name),
    potentiostat: entries.filter(([name, info]) => {
      const { queue, active, usesIds } = techniqueParameters(info)
      return queue && (!usesIds || active || /potentiostat|biologic/i.test(name))
    })
      .sort(([, a], [, b]) => Number(techniqueParameters(b).usesIds) - Number(techniqueParameters(a).usesIds))
      .map(([name]) => name),
  }
}

export function parseValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return value }
}

function record(entry: unknown): Record<string, unknown> | null {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : null
}

export interface ConfiguredWaferSpot {
  waferId: string
  position: string
  deviceLabel: string
  spotLabel: string
  coordinatesMm: { x: number; y: number; z: number }
  techniqueConfig: unknown
}

export function configuredWaferSpots(value: unknown): Array<[string, ConfiguredWaferSpot]> | null {
  const wafers = record(parseValue(value))
  if (!wafers) return null
  const spots: Array<[string, ConfiguredWaferSpot]> = []
  for (const [waferId, entry] of Object.entries(wafers)) {
    const positions = record(record(entry)?.measurement_positions)
    if (!positions) return null
    for (const [point, entry] of Object.entries(positions)) {
      const position = record(entry)
      const { x, y, z } = record(position?.coordinates) ?? {}
      if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number'
        || ![x, y, z].every(Number.isFinite)) return null
      const deviceLabel = `${waferId}_${point}`
      const spotLabel = typeof position?.label === 'string' && position.label.trim() ? position.label : deviceLabel
      spots.push([`storage:${deviceLabel}`, { waferId, position: point, deviceLabel, spotLabel,
        coordinatesMm: { x, y, z }, techniqueConfig: position?.measurement_protocol ?? null }])
    }
  }
  return spots
}

export function waferSpotProtocol(value: unknown) {
  const parsed = parseValue(value)
  const preserveIds = Array.isArray(record(parsed)?.techniques)
  const techniques = techniqueRows(parsed).map(({ name, id, parameters }) => ({
    ...(preserveIds && id ? { id } : {}), name, parameters: parameters ?? {},
  }))
  return techniques.length ? { techniques } : null
}

export type GasKind = 'argon' | 'nitrogen'
const gasAliases: Record<GasKind, string[]> = { argon: ['ar', 'argon'], nitrogen: ['n2', 'nitrogen', 'nitrogen gas'] }

export function gasTargetState(value: unknown, gas: GasKind) {
  const parsed = parseValue(value)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Waiting for the gas group target settings.')
  const group = parsed as { gas_list: unknown; composition: unknown; total_flow: unknown }
  if (!Array.isArray(group.gas_list) || !group.gas_list.length || group.gas_list.some((name) => typeof name !== 'string')
    || !Array.isArray(group.composition) || group.composition.length !== group.gas_list.length
    || group.composition.some((part) => typeof part !== 'number' || !Number.isFinite(part) || part < 0 || part > 100)
    || typeof group.total_flow !== 'number' || !Number.isFinite(group.total_flow) || group.total_flow < 0) {
    throw new Error('The gas group target settings are incomplete or invalid.')
  }
  const names = group.gas_list as string[]
  const composition = group.composition as number[]
  const totalFlow = group.total_flow
  if (new Set(names.map((name) => name.trim().toLowerCase())).size !== names.length) throw new Error('The gas group contains duplicate gas names.')
  const matches = names.flatMap((name, index) => gasAliases[gas].includes(name.trim().toLowerCase()) ? [index] : [])
  if (matches.length !== 1) throw new Error(`The gas group must contain exactly one ${gas === 'argon' ? 'Argon' : 'N₂'} entry.`)
  if (group.total_flow > 0 && Math.abs(composition.reduce((sum, part) => sum + part, 0) - 100) > 0.01) {
    throw new Error('The gas group target composition must total 100%.')
  }
  const flows = composition.map((part) => part * totalFlow / 100)
  return { names, composition, flows, index: matches[0] }
}

/** Change one absolute flow while preserving every other gas's current target. */
export function gasFlowTarget(value: unknown, gas: GasKind, flow: number, info: DeviceInfo | undefined) {
  if (!Number.isFinite(flow) || flow < 0) throw new Error('Flow must be a finite, non-negative number.')
  const target = gasTargetState(value, gas)
  const flows = [...target.flows]
  flows[target.index] = flow
  const total = flows.reduce((sum, part) => sum + part, 0)
  const members = parameterInfo(info, 'target')?.datainfo?.members as Record<string, unknown> | undefined
  const limits = members?.total_flow as ParamDataInfo | undefined
  if (!Number.isFinite(total) || total < (limits?.min ?? 0) || (limits?.max !== undefined && total > limits.max)) {
    throw new Error(`Combined gas flow must be within ${limits?.min ?? 0}–${limits?.max ?? 'the device limit'} ${limits?.unit ?? ''}.`)
  }
  // A zero total still needs a valid 100% composition for the device's validator.
  const composition = total > 0 ? flows.map((part) => part / total * 100)
    : target.names.map((_, index) => index === 0 ? 100 : 0)
  return { gas_list: [...target.names], composition, total_flow: total }
}

export interface TechniqueRow {
  number: string
  name: string
  queueIndex: number
  id?: string
  state?: string
  parameters: Record<string, unknown> | null
  details: Array<[string, string]>
}

/** Accept a single technique, a queue, or a queue keyed by technique number. */
export function techniqueRows(value: unknown): TechniqueRow[] {
  const parsed = parseValue(value)
  if (parsed === undefined || parsed === null || parsed === '') return []
  const root = record(parsed)
  const queue = parseValue(root?.techniques ?? root?.queue ?? parsed)
  const object = record(queue)
  const entries: Array<[string, unknown]> = Array.isArray(queue) ? queue.map((entry, index) => [String(index + 1), entry])
    : object && !('technique' in object || 'name' in object || 'technique_name' in object) && Object.keys(object).every((key) => /^\d+$/.test(key))
      ? Object.entries(object) : [['1', queue]]
  const flatten = (entry: unknown, path = ''): Array<[string, string]> => {
    if (entry !== null && typeof entry === 'object') {
      const fields = Object.entries(entry)
      if (fields.length) return fields.flatMap(([key, child]) => flatten(child, path ? `${path}.${key}` : key))
    }
    return [[path || 'Value', entry === null ? '—' : String(entry)]]
  }
  return entries.map(([index, entry], position) => {
    const technique = record(parseValue(entry))
    const queueIndex = Array.isArray(queue) ? position + 1 : Number(index)
    if (!technique) return { number: index, name: 'Technique', queueIndex, parameters: null, details: flatten(entry) }
    const { technique_number, number, technique_name, name, technique: kind, id, state, ...details } = technique
    return {
      number: String(technique_number ?? number ?? index),
      name: String(technique_name ?? name ?? kind ?? 'Technique'),
      queueIndex,
      id: typeof id === 'string' ? id : undefined,
      state: typeof state === 'string' ? state : undefined,
      parameters: record(details.parameters) ?? record(details.config) ?? record(details),
      details: flatten(state === undefined ? details : { state, ...details }),
    }
  })
}

export function techniqueActionSupported(info: DeviceInfo | undefined, action: 'edit' | 'remove') {
  if (techniqueParameters(info).usesIds) {
    const command = accessibleName(info, action)
    return !!command && (info?.commands?.includes(command) || parameterInfo(info, command)?.datainfo?.type === 'command')
  }
  const writable = (param: string) => parameterInfo(info, param)?.readonly !== true
    && (info?.params?.includes(param) || parameterInfo(info, param)?.readonly === false)
  return writable(`_${action}_technique_target`) && (action !== 'edit' || writable('_edit_technique_config'))
}

export async function changeTechnique(device: string, info: DeviceInfo | undefined, technique: TechniqueRow, patch?: Record<string, unknown>) {
  const action = patch ? 'edit' : 'remove'
  if (!techniqueActionSupported(info, action)) throw new Error('The device does not support this queue action.')
  const { queue, usesIds } = techniqueParameters(info, useAppStore.getState().latestValues, device)
  const configuration = () => useAppStore.getState().latestValues[`${device}.${queue}`]?.value
  if (usesIds) {
    const addr = await resolveDeviceAddr(device)
    const module = info?.module_name ?? info?.original_name
    if (!addr || !module) throw new Error('Cannot resolve the potentiostat queue module.')
    const current = techniqueRows(configuration()).find((entry) => entry.id && entry.id === technique.id)
    if (!current || current.name !== technique.name || JSON.stringify(current.parameters) !== JSON.stringify(technique.parameters)) {
      throw new Error('This queue entry changed while the window was open. Reopen the action to use the latest queue.')
    }
    if (!patch && (current.state === 'running' || current.state === 'held')) throw new Error('This queue entry is active.')
    const target = `${module}:${accessibleName(info, action)}`
    const argument = patch ? { id: current.id, parameters: JSON.stringify(patch) } : [current.id]
    const result = await api.sendRawRequest(addr, `do ${target} ${JSON.stringify(argument)}`)
    const [, specifier] = String(result.response ?? '').trim().match(/^done\s+(\S+)/) ?? []
    if (result.status !== 'sent' || specifier !== target) {
      throw new Error(result.response || 'The node did not confirm the command. Refresh before trying again.')
    }
    return
  }

  const target = `_${action}_technique_target`
  const selector = techniqueSelector(info, target, technique, configuration())
  if (patch) await api.writeDeviceParameter(device, '_edit_technique_config', JSON.stringify(patch))
  await api.writeDeviceParameter(device, target, selector)
}

/** Resolve the device enum and validate that this is still the selected queue entry. */
function techniqueSelector(info: DeviceInfo | undefined, parameter: string, technique: TechniqueRow, configuration: unknown) {
  const current = techniqueRows(configuration).find((entry) => entry.queueIndex === technique.queueIndex)
  if (!current || current.name !== technique.name || current.id !== technique.id
    || JSON.stringify(current.parameters) !== JSON.stringify(technique.parameters)) {
    throw new Error('This queue entry changed while the window was open. Close and reopen the action to use the latest queue.')
  }
  const fields = parameterInfo(info, parameter)?.datainfo?.members as Record<string, unknown> | undefined
  const nameInfo = fields?.name as { members?: Record<string, number> | string[] } | undefined
  let name: string | number = technique.name
  if (nameInfo?.members) {
    const members = nameInfo.members
    const entries = Array.isArray(members) ? members.map((label, index) => [label, index] as const) : Object.entries(members)
    const match = entries.find(([label]) => label.toLowerCase() === technique.name.toLowerCase())
    if (!match) throw new Error(`Technique ${technique.name} is not supported by this potentiostat's selector.`)
    name = match[1]
  }
  if (!Number.isSafeInteger(technique.queueIndex) || technique.queueIndex < 1) throw new Error('The technique has no valid queue position.')
  return { name, index: technique.queueIndex }
}

/** Resolve the individual gas flows from the group's measured composition and total flow. */
export function gasFlowReadings(devices: DeviceParamsMap, values: LatestValues, device: string, parameter: 'value' | 'target' = 'value',
  payload: LatestValue | undefined = values[`${device}.${parameter}`]) {
  const reading = parseValue(payload?.value)
  const group = reading && typeof reading === 'object' && !Array.isArray(reading)
    ? reading as { gas_list?: unknown; composition?: unknown; total_flow?: unknown } : {}
  const gases = Array.isArray(group.gas_list) ? group.gas_list : []
  const composition = Array.isArray(group.composition) ? group.composition : []
  const members = parameterInfo(devices[device], parameter)?.datainfo?.members as Record<string, unknown> | undefined
  const totalFlowInfo = members?.total_flow as ParamDataInfo | undefined
  const unit = totalFlowInfo?.unit || payload?.unit || ''
  const flow = (aliases: string[]) => {
    const index = gases.findIndex((gas) => aliases.includes(String(gas).trim().toLowerCase()))
    const percent = composition[index]
    if (index < 0 || typeof percent !== 'number' || !Number.isFinite(percent)
      || typeof group.total_flow !== 'number' || !Number.isFinite(group.total_flow)) return null
    return group.total_flow * percent / 100
  }
  return { argon: flow(gasAliases.argon), nitrogen: flow(gasAliases.nitrogen), unit }
}
