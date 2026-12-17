import { expect, test } from '@playwright/test'
import type { LiveRun, PlanItem, QueueState } from '../src/api/bluesky'

test('Bluesky is built into a legacy layout and controls the selected QueueServer', async ({ page }) => {
  const calls: string[] = []
  const queue: PlanItem[] = []
  const history: PlanItem[] = []
  let managerState = 'idle'
  let running: PlanItem | null = null
  await page.addInitScript(() => {
    sessionStorage.setItem('selectedLayout', 'Legacy Layout')
    sessionStorage.setItem('pendingLayoutRenderMode', 'configure')
    const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [] }
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Legacy Layout': layout }))
  })
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({ json: { status: 'ok', names: [], data: null, values: {} } }))
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {} }))
  await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', values: {} })))
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [
    { id: 'sample', label: 'Sample Environment', user_group: 'primary', documents: true, redis: false, console: false, notepad: false },
    { id: 'beamline', label: 'Beamline Control', user_group: 'beamline_control', documents: false, redis: false, console: false, notepad: true },
  ] } }))
  await page.route('**/api/bluesky/*/state', (route) => route.fulfill({ json: {
    status: { manager_state: managerState, worker_environment_exists: true, plan_queue_mode: { loop: false } },
    queue, history, running, devices: { det1: {} }, plans: { count: { parameters: [
      { name: 'detectors', kind: { name: 'POSITIONAL_OR_KEYWORD', value: 1 }, annotation: { type: 'typing.List[__DETECTOR__]', devices: { __DETECTOR__: ['det1'] } } },
      { name: 'num', kind: { name: 'POSITIONAL_OR_KEYWORD', value: 1 }, annotation: { type: 'int' }, default: '1' },
    ] } },
  } satisfies QueueState }))
  await page.route('**/api/bluesky/sample/command/*', (route) => {
    const action = new URL(route.request().url()).pathname.split('/').pop()!
    calls.push(action)
    if (action === 'add') {
      const plan = route.request().postDataJSON().item
      expect(plan.kwargs).toEqual({ detectors: ['det1'], num: 4 })
      queue.push({ ...plan, item_uid: 'plan-1' })
    }
    if (action === 'start') { running = queue.shift()!; managerState = 'executing_queue' }
    if (action === 'pause') managerState = 'paused'
    if (action === 'resume') managerState = 'executing_queue'
    if (action === 'stop') { history.push({ ...running!, result: { exit_status: 'stopped' } }); running = null; managerState = 'idle' }
    return route.fulfill({ json: { success: true } })
  })
  await page.route('**/api/bluesky/sample/live?*', (route) => route.fulfill({ json: {
    version: 2, received: 1, error: null, output: 'Run Engine ready',
    rows: [{ run: 'run-1', stream: 'primary', seq: 1, time: 1, data: { detector: 3.25 } }],
    runs: [{ start: { uid: 'run-1', scan_id: 14, plan_name: 'count' }, stop: { exit_status: 'success' } }],
  } }))

  await page.goto('/system')
  const main = page.getByRole('tab', { name: 'Main', exact: true })
  const bluesky = page.getByRole('tab', { name: 'Bluesky', exact: true })
  await expect(main).toHaveAttribute('aria-selected', 'true')
  await bluesky.click()
  await expect(bluesky).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('#layout-page-canvas')).toBeHidden()
  await expect(page.getByRole('button', { name: 'Remove page' })).toBeHidden()

  const editor = page.getByRole('region', { name: 'Plan editor' })
  await editor.getByLabel('Plan', { exact: true }).selectOption('count')
  await editor.getByLabel('Choose detectors').selectOption('det1')
  await editor.getByLabel('num', { exact: true }).fill('4')
  await editor.getByRole('button', { name: 'Add to queue' }).click()
  await page.getByRole('button', { name: 'Start queue' }).click()
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await page.getByRole('button', { name: 'Stop plan', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Plan history' }).getByText('stopped')).toBeVisible()
  expect(calls).toEqual(['add', 'start', 'pause', 'resume', 'pause', 'stop'])

  await page.getByRole('button', { name: 'Live Table' }).click()
  await expect(page.getByRole('cell', { name: '3.25' })).toBeVisible()
  await page.getByLabel('QueueServer', { exact: true }).selectOption('beamline')
  await expect(page.getByRole('button', { name: 'Live Table' })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Start queue' })).toBeDisabled()
  await main.click()
  await expect(page.locator('#layout-page-canvas')).toBeVisible()
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gas_system_layouts') || '{}'))
  expect(saved['Legacy Layout']).not.toHaveProperty('pages')
})

test('connected layouts show canvas zoom controls on layout pages only', async ({ page }) => {
  await page.addInitScript(() => {
    const canvas = { devices: [], valveIcons: [], plots: [], connections: [] }
    const label = (text: string) => ({ id: 'caption', type: 'label', text, left: '20px', top: '20px', width: '240px' })
    const layout = {
      ...canvas, decorations: [label('Main canvas')],
      pages: [{ id: 'measurement', name: 'Measurement', layout: { ...canvas, decorations: [label('Measurement canvas')] } }],
    }
    sessionStorage.setItem('selectedLayout', 'Connected Layout')
    sessionStorage.setItem('pendingLayoutRenderMode', 'connect')
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Connected Layout': layout }))
  })
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({ json: { status: 'ok', names: [], data: null } }))
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {} }))
  await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', values: {} })))
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [] } }))

  await page.goto('/system')
  await expect(page.locator('#main-panel')).toHaveClass(/gui-fullscreen/)
  const canvas = page.locator('#layout-page-canvas')
  const main = page.getByRole('tab', { name: 'Main', exact: true })
  const measurement = page.getByRole('tab', { name: 'Measurement', exact: true })
  const bluesky = page.getByRole('tab', { name: 'Bluesky', exact: true })
  const blueskyPanel = page.locator('#layout-page-bluesky')
  const zoom = page.getByRole('group', { name: 'Canvas zoom' })
  const grid = canvas.locator('#device-grid')

  await expect(canvas.getByText('Main canvas')).toBeVisible()
  await zoom.getByRole('button', { name: 'Zoom in' }).click()
  await expect(grid).toHaveCSS('transform', 'matrix(1.1, 0, 0, 1.1, 0, 0)')
  await zoom.getByRole('button', { name: 'Zoom out' }).click()
  await zoom.getByRole('button', { name: 'Zoom out' }).click()
  await expect(grid).toHaveCSS('transform', 'matrix(0.9, 0, 0, 0.9, 0, 0)')
  await zoom.getByRole('button', { name: 'Reset view (90%)', exact: true }).click()
  await expect(grid).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 0, 0)')
  for (let step = 0; step < 4; step++) await zoom.getByRole('button', { name: 'Zoom out' }).click()
  await measurement.click()
  await expect(canvas.getByText('Measurement canvas')).toBeVisible()
  await expect(zoom).toContainText('60%')
  await expect(grid).toHaveCSS('transform', 'matrix(0.6, 0, 0, 0.6, 0, 0)')
  await bluesky.click()
  await expect(blueskyPanel.getByRole('heading', { name: 'Bluesky' })).toBeVisible()
  await expect(canvas).toHaveCSS('display', 'none')
  await expect(zoom).toBeHidden()
  await measurement.click()
  await expect(blueskyPanel).toBeHidden()
  await expect(canvas.getByText('Measurement canvas')).toBeVisible()
  await expect(zoom).toContainText('60%')
  await main.click()
  await expect(canvas.getByText('Main canvas')).toBeVisible()
  await expect(grid).toHaveCSS('transform', 'matrix(0.6, 0, 0, 0.6, 0, 0)')
  await zoom.getByRole('button', { name: 'Reset view (60%)' }).click()
  await expect(zoom).toContainText('100%')
})

test('stored plans with empty argument mappings render and can be copied', async ({ page }) => {
  const stored = { name: 'count', item_type: 'plan', args: {}, kwargs: { num: 4 } }
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [
    { id: 'sample', label: 'Sample Environment', user_group: 'primary', notepad: true },
  ] } }))
  await page.route('**/api/bluesky/sample/state', (route) => route.fulfill({ json: {
    status: { manager_state: 'idle' }, plans: { count: { parameters: [
      { name: 'num', kind: { name: 'POSITIONAL_OR_KEYWORD', value: 1 }, default: '1' },
    ] } }, devices: {},
    queue: [{ ...stored, item_uid: 'queued' }], running: null,
    history: [{ ...stored, item_uid: 'finished', result: { exit_status: 'completed' } }],
  } }))
  await page.route('**/api/bluesky/sample/command/add_batch', (route) => route.fulfill({ json: { success: true } }))

  await page.goto('/bluesky')
  await expect(page.getByText('ZMQ online')).toBeVisible()
  const queue = page.getByRole('region', { name: 'Plan queue' })
  const history = page.getByRole('region', { name: 'Plan history' })
  await expect(queue.getByText('num=4')).toBeVisible()
  await expect(history.getByText('num=4')).toBeVisible()
  await queue.getByRole('button', { name: 'count' }).click()
  await expect(page.getByLabel('num', { exact: true })).toHaveValue('4')
  await history.getByRole('checkbox', { name: 'Select history count 1' }).check()
  const copied = page.waitForRequest('**/api/bluesky/sample/command/add_batch')
  await history.getByRole('button', { name: 'Copy to queue' }).click()
  expect((await copied).postDataJSON()).toEqual({ items: [{ ...stored, args: [] }] })
})

test('plan progress follows the current run and stays indeterminate without a point total', async ({ page }) => {
  const state: QueueState = { status: { manager_state: 'idle' }, plans: {}, devices: {}, queue: [], history: [], running: null }
  const runs: LiveRun[] = []
  let version = 0
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [
    { id: 'sample', label: 'Sample Environment', user_group: 'primary', documents: true, notepad: false },
  ] } }))
  await page.route('**/api/bluesky/sample/state', (route) => route.fulfill({ json: state }))
  await page.route('**/api/bluesky/sample/live?*', (route) => route.fulfill({ json: {
    version: ++version, received: Date.now() / 1000, error: null, output: '', runs,
    rows: [{ run: 'current-run', stream: 'baseline', seq: 10, time: 1, data: {} }],
  } }))

  await page.goto('/bluesky')
  await expect(page.getByText('ZMQ online')).toBeVisible()
  const progress = page.getByRole('progressbar', { name: 'Plan progress' })
  await expect(progress).toHaveCount(0)
  state.running = { name: 'scan', item_uid: 'plan' }
  state.status.manager_state = 'executing_queue'
  state.open_run_uids = []
  await expect(progress).toBeVisible()
  await expect(progress).not.toHaveAttribute('value')

  const run: LiveRun = { start: { uid: 'current-run', scan_id: 24, num_points: 10 }, stop: null, primary_events: 0 }
  runs.push(run, { start: { uid: 'other-run', num_points: 30 }, stop: null, primary_events: 27 })
  state.open_run_uids = ['current-run']
  await expect(progress).toHaveAttribute('max', '10')
  await expect(progress).toHaveAttribute('value', '0')
  run.primary_events = 4
  await expect(progress).toHaveAttribute('value', '4')
  await expect(page.getByText('4 / 10 points · 40%', { exact: true })).toBeVisible()
  state.status.manager_state = 'paused'
  await expect(page.getByText('Paused · 4 / 10 points · 40%', { exact: true })).toBeVisible()

  state.status.manager_state = 'executing_queue'
  state.running = { name: 'custom_plan', item_uid: 'new-plan' }
  state.open_run_uids = ['new-run']
  run.stop = { exit_status: 'success' }
  runs.push({ start: { uid: 'new-run' }, stop: null, primary_events: 3 })
  await expect(page.getByText('3 points recorded', { exact: true })).toBeVisible()
  await expect(progress).not.toHaveAttribute('value')
  state.status.manager_state = 'idle'
  state.running = null
  state.open_run_uids = null
  await expect(progress).toHaveCount(0)
})
