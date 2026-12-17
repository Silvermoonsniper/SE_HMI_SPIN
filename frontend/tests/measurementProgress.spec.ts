import { expect, test } from '@playwright/test'
import type { PlanItem } from '../src/api/bluesky'

test('measurement progress follows spot changes and individual techniques after Start queue', async ({ page }) => {
  const spot = 'wafer_001_measurement_position_2'
  const protocol = { techniques: [
    { name: 'OCV', parameters: { duration: 30 } }, { name: 'CV', parameters: { cycles: 3 } },
  ] }
  const configuration = { wafer_001: { measurement_positions: {
    measurement_position_1: { measurement_protocol: { techniques: [{ name: 'CA' }] } },
    measurement_position_2: { measurement_protocol: protocol },
  } } }
  const change = { name: 'ascend_sample_change', item_uid: 'change', kwargs: { measurement_id: spot, argon_flow: 15, n2_flow: 5 } }
  const measure = { name: 'ascend_run_potentiostat', item_uid: 'run', kwargs: {
    measurement_id: spot, wafer_configuration: JSON.stringify(configuration),
  } }
  const queue: PlanItem[] = [change, measure]
  let running: PlanItem | null = null
  let paused = false
  let reject = true
  const history: PlanItem[] = [{ ...measure, item_uid: 'older', result: { exit_status: 'completed' } }]
  const device = 'sim_potentiostat_queue'
  const key = device + '._queue'
  let report = (_techniques: string[]) => {}
  await page.routeWebSocket('**/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', values: {} }))
    report = (techniques) => socket.send(JSON.stringify({ type: 'update', data: { key,
      value: JSON.stringify(techniques.map((technique, index) => ({ technique, state: index ? 'queued' : 'running' }))),
    } }))
  })
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {
    [device]: { module_name: 'queue', all_params: ['_queue', '_current_technique'] },
  } }))
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({ json: { status: 'ok', names: [], data: null } }))
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [{ id: 'ascend', label: 'ASCEND' }] } }))
  await page.route('**/api/bluesky/ascend/state', (route) => route.fulfill({ json: {
    status: { manager_state: paused ? 'paused' : running ? 'executing_queue' : 'idle', worker_environment_exists: true },
    queue, running, history, devices: {}, plans: {},
  } }))
  await page.route('**/api/bluesky/ascend/command/start', (route) => {
    if (reject) return route.fulfill({ status: 409, json: { detail: 'Start rejected' } })
    running = queue.shift()!
    return route.fulfill({ json: { success: true } })
  })
  await page.addInitScript(() => {
    if (sessionStorage.getItem('selectedLayout')) return
    sessionStorage.setItem('selectedLayout', 'Demo')
    sessionStorage.setItem('pendingLayoutRenderMode', 'configure')
    const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [] }
    localStorage.setItem('gas_system_layouts', JSON.stringify({ Demo: layout }))
  })
  await page.goto('/system')
  await page.locator('#device-grid').click({ button: 'right', position: { x: 80, y: 55 } })
  await page.getByText('Add customized element', { exact: true }).hover()
  await page.getByRole('button', { name: 'Measurement progress tab' }).click()
  const table = page.getByRole('table', { name: 'Measurement steps' })
  await expect(table.getByRole('columnheader')).toHaveText(['Step number', 'Description', 'Status'])
  await page.getByRole('button', { name: 'Save layout', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  const main = page.getByRole('tab', { name: 'Main', exact: true })
  const bluesky = page.getByRole('tab', { name: 'Bluesky', exact: true })
  const start = page.getByRole('button', { name: 'Start queue' })
  await bluesky.click()
  await start.click()
  await expect(page.getByRole('alert')).toContainText('Start rejected')
  await main.click()
  await expect(table).toContainText('Start queue')
  reject = false
  await bluesky.click()
  await start.click()
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled()
  await main.click()
  const rows = table.locator('tbody tr')
  const statuses = rows.locator('td:last-child')
  await expect(statuses).toHaveText(['Running', 'Pending', 'Pending'])
  await expect(rows.locator('td:first-child')).toHaveText(['1', '2', '3'])
  await expect(rows.first()).toContainText('Change measurement spot to wafer 001 · spot 2')
  await expect(rows.nth(1)).toContainText('Run OCV for 30 s')
  await expect(rows.nth(2)).toContainText('Run CV for 3 cycles')
  history.push({ ...change, result: { exit_status: 'completed' } })
  running = queue.shift()!
  report(['OCV', 'CV'])
  await expect(statuses).toHaveText(['Finished', 'Running', 'Pending'])
  await expect(rows.first()).toHaveCSS('background-color', 'rgb(219, 245, 228)')
  await expect(rows.nth(1)).toHaveCSS('background-color', 'rgb(255, 234, 133)')
  await expect(rows.nth(2)).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  report(['CV'])
  await expect(statuses).toHaveText(['Finished', 'Finished', 'Running'])
  paused = true
  await expect(statuses).toHaveText(['Finished', 'Finished', 'Paused'])
  paused = false
  history.push({ ...measure, result: { exit_status: 'completed' } })
  running = null
  await expect(statuses).toHaveText(['Finished', 'Finished', 'Finished'])
  await page.evaluate(() => sessionStorage.setItem('pendingLayoutRenderMode', 'connect'))
  await page.reload()
  await expect(statuses).toHaveText(['Finished', 'Finished', 'Finished'])

  queue.push({ ...measure, item_uid: 'second-run' })
  await bluesky.click()
  await start.click()
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeEnabled()
  await main.click()
  report(['CV'])
  await expect(statuses).toHaveText(['Finished', 'Running'])
  report([])
  history.push({ ...measure, item_uid: 'second-run', result: { exit_status: 'failed' } })
  running = null
  await expect(statuses).toHaveText(['Finished', 'Failed'])
})
