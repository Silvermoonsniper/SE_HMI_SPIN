export type Values = Record<string, unknown>

export interface BlueskyServer {
  id: string
  label: string
  user_group: string
  notepad: boolean
  documents: boolean
  redis: boolean
  console: boolean
}

export interface PlanItem {
  name: string
  item_type?: 'plan' | 'instruction'
  args?: unknown[]
  kwargs?: Values
  meta?: Values | Values[]
  item_uid?: string
  user?: string
  user_group?: string
  result?: { exit_status?: string; run_uids?: string[]; scan_ids?: number[]; msg?: string; traceback?: string }
}

export interface PlanParameter {
  name: string
  description?: string
  kind: { name: string; value: number }
  default?: string
  default_value?: unknown
  annotation?: { type?: string; devices?: Record<string, string[]>; plans?: Record<string, string[]>; enums?: Record<string, string[]> }
  min?: string | number
  max?: string | number
  step?: string | number
}

export interface PlanDescription {
  description?: string
  parameters?: PlanParameter[]
}

export interface QueueState {
  status: {
    manager_state: string
    re_state?: string
    ip_kernel_state?: string
    worker_environment_exists?: boolean
    queue_stop_pending?: boolean
    queue_autostart_enabled?: boolean
    plan_queue_mode?: { loop: boolean }
    pause_pending?: boolean
    items_in_queue?: number
  }
  queue: PlanItem[]
  running: PlanItem | null
  open_run_uids?: string[] | null
  history: PlanItem[]
  plans: Record<string, PlanDescription>
  devices: Record<string, Values>
}

export interface ExperimentData {
  projects: Record<string, string[]>
  experiment: string | null
  sample: string | null
  scan_id: number | null
}

export interface LiveRun {
  start: Values & {
    uid: string; time?: number; scan_id?: number; plan_name?: string; num_points?: number
    queue_server?: { queue_item_uid?: string }
  }
  stop: (Values & { exit_status?: string }) | null
  primary_events: number
}

export interface LiveRow {
  run: string
  stream: string
  seq: number
  time: number | null
  data: Values
}

export interface LiveDocuments {
  version: number
  received: number | null
  error: string | null
  output: string
  rows?: LiveRow[]
  runs?: LiveRun[]
}

const ROOT = '/api/bluesky'

async function request(path: string, data?: object, signal?: AbortSignal) {
  const response = await fetch(`${ROOT}${path}`, {
    signal,
    ...(data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail : `Bluesky request failed (${response.status}).`)
  }
  return response
}

const pathFor = (id: string) => `/${encodeURIComponent(id)}`

function normalizePlanItem(item: PlanItem): PlanItem {
  const args: unknown = item.args
  if (args === undefined || Array.isArray(args)) return item
  if (args === null || (typeof args === 'object' && Object.keys(args).length === 0)) {
    return { ...item, args: [] }
  }
  throw new Error(`QueueServer returned invalid positional arguments for ${item.name}.`)
}

export const blueskyApi = {
  async servers(signal?: AbortSignal): Promise<BlueskyServer[]> {
    return (await (await request('/servers', undefined, signal)).json()).servers
  },
  async state(id: string, signal?: AbortSignal): Promise<QueueState> {
    const state: QueueState = await (await request(`${pathFor(id)}/state`, undefined, signal)).json()
    return { ...state, queue: state.queue.map(normalizePlanItem), history: state.history.map(normalizePlanItem),
      running: state.running ? normalizePlanItem(state.running) : null }
  },
  async command(id: string, action: string, data: object) {
    return (await request(`${pathFor(id)}/command/${action}`, data)).json()
  },
  async live(id: string, after: number, signal?: AbortSignal): Promise<LiveDocuments> {
    return (await request(`${pathFor(id)}/live?after=${after}`, undefined, signal)).json()
  },
  async experiments(id: string, signal?: AbortSignal): Promise<ExperimentData> {
    return (await request(`${pathFor(id)}/experiments`, undefined, signal)).json()
  },
  async sample(id: string, experiment: string, sample: string, create: boolean): Promise<ExperimentData> {
    return (await request(`${pathFor(id)}/experiments`, { experiment, sample, create })).json()
  },
  async parseBatch(csv: string): Promise<{ items: PlanItem[]; plan_arguments: string[] }> {
    return (await request('/batches/parse', { csv })).json()
  },
  async exportBatch(items: PlanItem[]): Promise<Blob> {
    return (await request('/batches/export', { items })).blob()
  },
  consoleUrl(id: string): string {
    const url = new URL(`/ws/bluesky/${encodeURIComponent(id)}/console`, window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return url.href
  },
}
