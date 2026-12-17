import { expect, test } from '@playwright/test'
import type { PlanItem } from '../src/api/bluesky'

for (const mode of ['configure', 'connect']) {
  for (const livePosition of [true, false]) {
    test(`existing spots are editable in both wafer modes in ${mode} with ${livePosition ? 'string positions' : 'saved wafer IDs'}`, async ({ page }) => {
      const positionDevice = 'demo_sample_at_measurement_position'
      const devices = { [positionDevice]: {
        module_name: 'sample_at_measurement_position', params: ['target'], all_params: ['value', 'target'], commands: [],
        param_info: [{ target: { datainfo: { type: 'string' }, readonly: false } }, { value: { datainfo: { type: 'string' }, readonly: true } }],
      } }
      const values = livePosition ? {
        [`${positionDevice}.value`]: { value: 'wafer_001_measurement_position_1', unit: '', state: 'State.OK', state_str: '' },
        [`${positionDevice}.target`]: { value: 'wafer_001_measurement_position_2', unit: '', state: 'State.OK', state_str: '' },
      } : {}
      const session = (waferId: string) => ({
        waferId, spotLabel: 'Saved spot', capturedAt: '2026-11-17T10:00:00Z',
        coordinatesMm: { x: 3, y: 2 }, argonFlow: null, nitrogenFlow: null, flowUnit: '',
        techniqueConfig: null, activeTechnique: '', sources: { spotDevice: positionDevice, gasDevice: '', potentiostatDevice: '' },
      })
      await page.route('**/c/device_params.json', (route) => route.fulfill({ json: devices }))
      await page.route('http://127.0.0.1:5174/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname
        await route.fulfill({ json: path === '/api/latest_values' ? values
          : path === '/api/plot_updates' ? { status: 'ok', mode: 'history', samples: {}, server_time_ms: Date.now() }
          : { status: 'ok', names: [], files: [], data: null } })
      })
      await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', values })))
      const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [{
        id: 'wafer', type: 'wafer_measurement_tab', left: '20px', top: '20px', width: '800px', height: '650px',
        waferMeasurement: { sessions: livePosition ? {} : { first: session('wafer_001'), second: session('wafer_002') } },
      }] }
      await page.addInitScript(({ layout, mode }) => {
        sessionStorage.setItem('selectedLayout', 'Wafer demo')
        sessionStorage.setItem('pendingLayoutRenderMode', mode)
        localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Wafer demo': layout }))
      }, { layout, mode })
      await page.goto('/system')
      const tab = page.getByLabel('Wafer measurement tab', { exact: true })
      const graphic = tab.getByRole('group', { name: 'Wafer measurement spots', exact: true })
      const materials = tab.getByRole('tab', { name: 'Mode 1: Materials Library' })
      const uniform = tab.getByRole('tab', { name: 'Mode 2: Uniform Deposition' })
      const spot = graphic.getByRole('button', { name: livePosition ? 'wafer_001_measurement_position_2' : 'Session spot Saved spot', exact: true })
      const dialog = page.getByRole('dialog', { name: 'Add spot to measurement session', exact: true })
      const editDialog = page.getByRole('dialog', { name: 'Edit measurement session spot', exact: true })
      await expect(materials).toHaveAttribute('aria-selected', 'true')
      await expect(tab.getByRole('combobox', { name: 'Wafer ID', exact: true })).toHaveText('wafer_001')
      await spot.click()
      await expect(editDialog.getByRole('textbox', { name: 'Spot name' })).toBeEditable()
      await editDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(spot).toHaveAttribute('aria-pressed', 'true')
      await expect(dialog).toBeHidden()
      await spot.press('Enter')
      await expect(editDialog).toBeVisible()
      await page.keyboard.press('Escape')
      const before = await tab.boundingBox()
      const box = await graphic.boundingBox()
      if (!box || !before) throw new Error('Wafer picture is missing')
      await graphic.click({ position: { x: box.width * .4, y: box.height * .35 } })
      await expect(dialog).toBeHidden()

      await materials.press('ArrowRight')
      await expect(uniform).toBeFocused()
      await expect(uniform).toHaveAttribute('aria-selected', 'true')
      await expect(spot).toHaveAttribute('aria-pressed', 'true')
      // Click a blank point inside the wafer, including slight mouse movement.
      await page.mouse.move(box.x + box.width * .4, box.y + box.height * .35)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width * .4 + 2, box.y + box.height * .35 + 2)
      await page.mouse.up()
      await expect(dialog).toBeVisible()
      await expect(dialog.getByRole('textbox', { name: 'Spot name' })).toBeEditable()
      await expect(dialog.getByLabel('Spot X (mm)')).not.toHaveText('0')
      expect((await tab.boundingBox())?.x).toBeCloseTo(before.x)
      expect((await tab.boundingBox())?.y).toBeCloseTo(before.y)
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      if (!livePosition) {
        await tab.getByRole('combobox', { name: 'Wafer ID', exact: true }).click()
        await tab.getByRole('option', { name: 'wafer_002', exact: true }).click()
        await graphic.click({ position: { x: box.width / 2, y: box.height / 2 } })
        await expect(dialog).toContainText('wafer_002')
        await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      }
      await materials.click()
      await spot.click()
      await expect(editDialog).toBeVisible()
      await editDialog.getByLabel('Argon flow (ml/min)').fill('10')
      await editDialog.getByLabel('N₂ flow (ml/min)').fill('0')
      await editDialog.getByRole('button', { name: 'Save changes' }).click()
      await expect(editDialog).toBeHidden()
      await spot.click()
      await expect(editDialog.getByLabel('Argon flow (ml/min)')).toHaveValue('10')
      await expect(editDialog.getByLabel('N₂ flow (ml/min)')).toHaveValue('0')
    })
  }
}

test('the wafer tab scans storage and lets the operator select a scanned wafer', async ({ page }) => {
  const storage = 'sample_changer_storage'
  const devices = { [storage]: {
    module_name: 'storage', params: [], all_params: ['value', 'status', '_scan'], commands: ['_scan'],
  } }
  const reading = (value: unknown, state = 'State.OK') => ({ value, unit: '', state, state_str: '' })
  const values = {
    [`${storage}.value`]: reading([]),
    [`${storage}.status`]: reading([100, 'Idle']),
  }
  const commands: string[] = []
  let sendUpdate: (key: string, value: unknown, state?: string) => void = () => {
    throw new Error('WebSocket has not connected')
  }
  await page.routeWebSocket('**/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', values }))
    sendUpdate = (key, value, state) => {
      values[key] = reading(value, state)
      socket.send(JSON.stringify({ type: 'update', data: { key, ...values[key] } }))
    }
  })
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: devices }))
  await page.route('http://127.0.0.1:5174/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/send_request') {
      commands.push(route.request().postDataJSON().command)
      if (commands.length === 1) sendUpdate(`${storage}.status`, [300, 'Scanning'], 'State.BUSY')
      await route.fulfill({ json: { status: 'sent', response: commands.length === 1
        ? 'done storage:_scan [null,{}]'
        : 'error_do storage:_scan ["ImpossibleError","Storage scan unavailable",{}]' } })
      return
    }
    await route.fulfill({ json: path === '/api/latest_values' ? values
      : path === '/api/node_for_device' ? { status: 'ok', addr: 'sim:10767' }
      : { status: 'ok', names: [], files: [], data: null } })
  })
  const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [{
    id: 'wafer', type: 'wafer_measurement_tab', left: '20px', top: '20px', width: '800px', height: '650px',
  }] }
  await page.addInitScript((layout) => {
    sessionStorage.setItem('selectedLayout', 'Wafer demo')
    sessionStorage.setItem('pendingLayoutRenderMode', 'connect')
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Wafer demo': layout }))
  }, layout)
  await page.goto('/system')

  const scan = page.getByRole('button', { name: 'Scan wafer sample' })
  const scanned = page.getByRole('region', { name: 'Scanned wafers' })
  await expect(scanned.getByText('No scanned wafers.')).toBeVisible()
  await expect(scanned).toHaveCSS('padding-left', '20px')
  await expect(scanned).toHaveCSS('margin-left', '0px')
  await expect(page.getByRole('tablist', { name: 'Wafer measurement mode' })).toHaveCSS('margin-right', '0px')
  await expect(page.getByLabel('Wafer measurement tab', { exact: true })).toHaveCSS('overflow', 'hidden')
  await expect(scan).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(scan).toHaveCSS('background-color', 'rgb(37, 94, 185)')
  await scan.click()
  await expect(scanned.getByRole('status')).toHaveText('Scanning storage…')
  await expect(scan).toBeDisabled()
  await expect.poll(() => commands).toEqual(['do storage:_scan'])
  sendUpdate(`${storage}.value`, ['wafer_001', '', 'wafer_002', 'wafer_001'])
  sendUpdate(`${storage}.status`, [100, 'Idle'])
  await expect(scanned.getByRole('listitem')).toHaveCount(2)
  const wafer = scanned.getByRole('button', { name: 'wafer_002' })
  await wafer.click()
  await expect(wafer).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('combobox', { name: 'Wafer ID' })).toHaveText('wafer_002')

  await scan.click()
  await expect(scanned.getByRole('alert')).toContainText('Storage scan unavailable')
  await expect(scan).toBeEnabled()
})

test('a movable session preview reconfirms the complete Bluesky batch before upload', async ({ page }) => {
  const storage = 'ascend_storage'
  const gas = 'ascend_mfc_group'
  const configuration = {
    wafer_001: { measurement_positions: {
      measurement_position_1: { label: 'Centre', coordinates: { x: 20, y: 10, z: 2 },
        measurement_protocol: { techniques: [{ name: 'CV', parameters: { cycles: 3 } }, { name: 'OCV', parameters: { duration: 30 } }] } },
    } },
    wafer_002: { measurement_positions: {
      measurement_position_2: { label: 'Edge', coordinates: { x: 40, y: 12, z: 2 },
        measurement_protocol: { techniques: [{ name: 'CA', parameters: { cycles: 1 } }] } },
    } },
  }
  const reading = (value: unknown) => ({ value, unit: '', state: 'State.OK', state_str: '' })
  const values = {
    [`${storage}._wafer_configuration`]: reading(JSON.stringify(configuration)),
    [`${gas}.target`]: reading({ gas_list: ['Ar', 'N2'], composition: [75, 25], total_flow: 20 }),
  }
  const flow = { datainfo: { type: 'struct', members: { gas_list: {}, composition: {}, total_flow: { unit: 'ml/min' } } } }
  const devices = {
    [storage]: { module_name: 'storage', params: ['_wafer_configuration'], all_params: ['_wafer_configuration'], commands: [] },
    [gas]: { module_name: 'MFC_group_1', params: ['target'], all_params: ['target', 'value'], commands: [],
      param_info: [{ value: flow, target: flow }] },
  }
  const batches: PlanItem[][] = []
  const hardwareWrites: string[] = []
  await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', values })))
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: devices }))
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({
    json: route.request().url().endsWith('/latest_values') ? values : { status: 'ok', names: [], files: [], data: null },
  }))
  await page.route('**/api/bluesky/servers', (route) => route.fulfill({ json: { servers: [
    { id: 'beamline', label: 'Beamline' }, { id: 'ascend', label: 'ASCEND' },
  ] } }))
  await page.route('**/api/{wafer_spots,device_parameter,send_request}', (route) => {
    hardwareWrites.push(route.request().url())
    return route.fulfill({ status: 400, json: { error: 'Unexpected write' } })
  })
  await page.route('**/api/bluesky/*/state', (route) => route.fulfill({ json: {
    status: { manager_state: 'idle' }, plans: route.request().url().endsWith('/ascend/state')
      ? { ascend_sample_change: {}, ascend_run_potentiostat: {} } : {},
    queue: [], running: null, history: [], devices: {},
  } }))
  await page.route('**/api/bluesky/*/command/*', async (route) => {
    expect(new URL(route.request().url()).pathname).toBe('/api/bluesky/ascend/command/add_batch')
    batches.push(route.request().postDataJSON().items)
    if (batches.length === 1) {
      await route.fulfill({ status: 409, json: { detail: 'QueueServer rejected this batch.' } })
    } else await route.fulfill({ json: { success: true } })
  })
  const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [{
    id: 'wafer', type: 'wafer_measurement_tab', left: '20px', top: '20px', width: '800px', height: '650px',
  }] }
  await page.addInitScript((layout) => {
    sessionStorage.setItem('selectedLayout', 'Wafer demo')
    sessionStorage.setItem('pendingLayoutRenderMode', 'connect')
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Wafer demo': layout }))
  }, layout)
  await page.goto('/system')

  const marker = page.getByRole('button', { name: 'Session spot Centre' })
  const edit = page.getByRole('dialog', { name: 'Edit measurement session spot' })
  const argon = edit.getByLabel('Argon flow (ml/min)')
  const nitrogen = edit.getByLabel('N₂ flow (ml/min)')
  await marker.click()
  await expect(argon).toHaveValue('15')
  await expect(nitrogen).toHaveValue('5')
  await argon.fill('3000')
  await edit.getByRole('button', { name: 'Save changes' }).click()
  await expect(edit.getByRole('alert')).toContainText('at most 3000 ml/min')
  await argon.fill('12.5')
  await nitrogen.fill('7')
  await edit.getByRole('button', { name: 'Save changes' }).click()
  await expect(edit).toBeHidden()
  await marker.click()
  await expect(argon).toHaveValue('12.5')
  await expect(nitrogen).toHaveValue('7')
  await argon.fill('99')
  await edit.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(hardwareWrites).toEqual([])

  const open = page.getByRole('button', { name: 'Confirm and upload measurement session to Bluesky' })
  const dialog = page.getByRole('dialog', { name: 'Measurement session preview' })
  await open.click()
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(batches).toHaveLength(0)
  await expect(open).toBeFocused()

  await open.click()
  const rows = dialog.getByRole('list', { name: 'Measurement session preview spots' }).locator(':scope > li')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('Centre')
  await expect(rows.nth(0)).toContainText('Ar 12.5 ml/min · N₂ 7 ml/min')
  await expect(rows.nth(1)).toContainText('Ar 15 ml/min · N₂ 5 ml/min')
  await expect(rows.nth(1)).toContainText('wafer_002')
  await rows.nth(0).getByText('CV → OCV').click()
  await expect(rows.nth(0).locator('pre').first()).toContainText('"cycles": 3')
  await expect(dialog.getByRole('alert')).toContainText('Required plans are unavailable')
  const confirm = dialog.getByRole('button', { name: 'Reconfirm and upload' })
  await expect(confirm).toBeDisabled()

  const handle = dialog.getByRole('heading', { name: 'Measurement session preview' })
  const from = await handle.boundingBox()
  if (!from) throw new Error('Preview title is missing')
  await page.mouse.move(from.x + 5, from.y + 5)
  await page.mouse.down()
  await page.mouse.move(from.x + 85, from.y + 35, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => (await handle.boundingBox())?.x).toBeGreaterThan(from.x + 60)
  expect(batches).toHaveLength(0)

  await dialog.getByLabel('Bluesky QueueServer').selectOption('ascend')
  await confirm.click()
  await expect(dialog.getByRole('alert')).toHaveText('QueueServer rejected this batch.')
  await expect(dialog).toBeVisible()
  await confirm.click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('Uploaded 4 plans for 2 measurement spots to ASCEND.')).toBeVisible()
  expect(batches).toHaveLength(2)
  expect(batches[1].map(({ name, kwargs }) => [name, kwargs?.measurement_id])).toEqual([
    ['ascend_sample_change', 'wafer_001_measurement_position_1'],
    ['ascend_run_potentiostat', 'wafer_001_measurement_position_1'],
    ['ascend_sample_change', 'wafer_002_measurement_position_2'],
    ['ascend_run_potentiostat', 'wafer_002_measurement_position_2'],
  ])
  expect(batches[1][0].kwargs).toMatchObject({ argon_flow: 12.5, n2_flow: 7 })
  expect(batches[1][2].kwargs).toMatchObject({ argon_flow: 15, n2_flow: 5 })
  expect(JSON.parse(batches[1][3].kwargs?.wafer_configuration as string)).toEqual(configuration)
})

test('session spots follow sample changer updates and potentiostat commands use queue item IDs', async ({ page }) => {
  const storage = 'sample_changer_storage'
  const queue = 'sim_potentiostat_queue'
  const device = (module_name: string, all_params: string[], commands: string[] = []) => ({
    module_name, params: [], all_params, commands,
  })
  const devices = {
    [storage]: device('storage', ['_wafer_configuration']),
    [queue]: device('queue', ['_queue', '_current_technique', '_edit', '_remove', '_get_schema'], ['_edit', '_remove', '_get_schema']),
  }
  const protocol = { techniques: [{ name: 'CV', parameters: { cycles: 3 } }] }
  const waferConfigurationKey = `${storage}.wafer_configuration`
  const waferConfig = (wafer: string, x: number) => JSON.stringify({
    [wafer]: { measurement_positions: {
      measurement_position_1: { coordinates: { x, y: 10, z: 2 }, measurement_protocol: protocol },
    } },
  })
  const reading = (value: string) => ({ value, unit: '', state: 'State.OK', state_str: '' })
  const running = { id: 'item-running', technique: 'CA', parameters: { cycles: 1 }, state: 'running' }
  const queued = { id: 'item-pending', technique: 'CV', parameters: { cycles: 3 }, state: 'queued' }
  const values: Record<string, ReturnType<typeof reading>> = {
    [waferConfigurationKey]: reading(waferConfig('wafer_001', 20)),
    [`${queue}._queue`]: reading(JSON.stringify([running, queued])),
    [`${queue}._current_technique`]: reading('CA'),
  }
  const commands: string[] = []
  let savedSpotConfig: unknown
  let savedSpotIds: string[] = []
  const waferWrites: Array<{ position?: string; coordinates?: { x: number; y: number; z: number }; label?: string }> = []
  let sendMetadata: () => void = () => { throw new Error('WebSocket has not connected') }
  let sendUpdate: (key: string, value: string) => void = () => { throw new Error('WebSocket has not connected') }
  await page.routeWebSocket('**/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', values }))
    sendMetadata = () => socket.send(JSON.stringify({
      type: 'update', data: { key: 'nodemanager.device_params', value: devices, unit: '', state: 'State.OK', state_str: '' },
    }))
    sendUpdate = (key, value) => {
      values[key] = reading(value)
      socket.send(JSON.stringify({ type: 'update', data: { key, ...values[key] } }))
    }
  })
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {} }))
  await page.route('http://127.0.0.1:5174/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/send_request') {
      const { command } = route.request().postDataJSON()
      if (command === 'do queue:_get_schema') {
        const schema = {
          oneOf: [{ $ref: '#/$defs/OCVItem' }], $defs: {
            OCVItem: { properties: { technique: { const: 'OCV' }, parameters: { $ref: '#/$defs/OCVSettings' } } },
            OCVSettings: { properties: { duration: { type: 'number', title: 'Duration', default: 45, minimum: 0, maximum: 120 } } },
          },
        }
        await route.fulfill({ json: { status: 'sent', response: `done queue:_get_schema ${JSON.stringify([JSON.stringify(schema), {}])}` } })
        return
      }
      commands.push(command)
      const target = command.split(' ')[1]
      await route.fulfill({ json: { status: 'sent', response: `done ${target} [null,{}]` } })
      return
    }
    if (path === '/api/wafer_spots') {
      const update = route.request().postDataJSON()
      waferWrites.push(update)
      expect(update.device).toBe(storage)
      const configuration = JSON.parse(values[waferConfigurationKey].value)
      const positions = configuration[update.wafer_id].measurement_positions
      const position = update.position ?? `measurement_position_${Object.keys(positions).length + 1}`
      const entry = positions[position] ?? { coordinates: update.coordinates }
      if (update.label !== undefined) entry.label = update.label
      if (update.measurement_protocol !== undefined) entry.measurement_protocol = update.measurement_protocol
      positions[position] = entry
      const matching = Object.entries(positions as Record<string, { label?: string; measurement_protocol?: unknown }>)
        .filter(([, spot]) => spot.label === 'Edited spot' || spot.label === 'Renamed spot')
      savedSpotIds = matching.map(([id]) => id)
      savedSpotConfig = matching[0]?.[1].measurement_protocol
      const serialized = JSON.stringify(configuration)
      sendUpdate(waferConfigurationKey, serialized)
      await route.fulfill({ json: { status: 'ok', position, configuration: serialized } })
      return
    }
    await route.fulfill({ json: path === '/api/latest_values' ? values
      : path === '/api/node_for_device' ? { status: 'ok', addr: 'sim:10767' }
      : { status: 'ok', names: [], files: [], data: null } })
  })
  const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [{
    id: 'wafer', type: 'wafer_measurement_tab', left: '20px', top: '20px', width: '800px', height: '650px',
    waferMeasurement: {
      potentiostatDevice: 'potentiostat_biologic_SP200',
      sessions: {
        legacy: {
          waferId: 'old_wafer', spotLabel: 'Saved spot', capturedAt: '2026-11-17T10:00:00Z',
          argonFlow: null, nitrogenFlow: null, flowUnit: '', techniqueConfig: null, activeTechnique: '',
        },
        removed: {
          waferId: 'wafer_001', spotLabel: 'Removed storage spot', capturedAt: '2026-11-17T10:00:00Z',
          argonFlow: null, nitrogenFlow: null, flowUnit: '', techniqueConfig: null, activeTechnique: '',
          storageLink: { device: storage, position: 'measurement_position_4' },
        },
      },
      spotOverrides: { [`${storage}:storage:wafer_001_measurement_position_1`]: { spotLabel: 'Stale label',
        techniqueConfig: { techniques: [{ name: 'CV', parameters: { cycles: 99 } }] } } },
    },
  }] }
  await page.addInitScript((layout) => {
    sessionStorage.setItem('selectedLayout', 'Wafer demo')
    sessionStorage.setItem('pendingLayoutRenderMode', 'connect')
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Wafer demo': layout }))
  }, layout)
  await page.goto('/system')

  const spots = page.getByRole('region', { name: 'Measurement session spots' })
  const map = page.getByRole('group', { name: 'Wafer measurement spots' })
  await expect(spots.getByRole('button', { name: 'wafer_001_measurement_position_1' })).toBeVisible()
  await expect(spots.getByText('X: 20 mm · Y: 10 mm · Z: 2 mm')).toBeVisible()
  await spots.getByText('Measurement protocol', { exact: true }).click()
  await expect(spots.locator('pre')).toContainText('"cycles": 3')
  await expect(spots.getByText('Saved spot')).toHaveCount(0)
  const configuredDialog = page.getByRole('dialog', { name: 'Edit measurement session spot' })
  const configuredMarker = map.getByRole('button', { name: 'Session spot wafer_001_measurement_position_1' })
  await configuredMarker.click()
  await expect(configuredDialog.getByRole('textbox', { name: 'Spot name' })).toHaveValue('wafer_001_measurement_position_1')
  await expect(configuredDialog.getByLabel('Spot Z (mm)')).toHaveText('2')
  await expect(configuredDialog.getByRole('listitem')).toContainText('1 · CV')
  await configuredDialog.getByRole('textbox', { name: 'Spot name' }).fill('Configured spot edit')
  await configuredDialog.getByRole('button', { name: 'Edit technique 1 CV' }).click()
  await configuredDialog.getByRole('spinbutton', { name: 'cycles' }).fill('8')
  await configuredDialog.getByRole('button', { name: 'Apply changes' }).click()
  await configuredDialog.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(configuredDialog).toBeHidden()
  expect(waferWrites[0]).toMatchObject({ device: storage, wafer_id: 'wafer_001', position: 'measurement_position_1',
    label: 'Configured spot edit', measurement_protocol: { techniques: [{ name: 'CV', parameters: { cycles: 8 } }] },
    expected: { label: 'wafer_001_measurement_position_1', measurement_protocol: protocol },
  })
  const renamedMarker = map.getByRole('button', { name: 'Session spot Configured spot edit', exact: true })
  await expect(renamedMarker).toHaveAttribute('aria-pressed', 'true')
  await expect(configuredMarker).toHaveCount(0)
  const updatedConfiguration = JSON.parse(values[waferConfigurationKey].value)
  updatedConfiguration.wafer_001.measurement_positions.measurement_position_1.coordinates.x = 22
  sendUpdate(waferConfigurationKey, JSON.stringify(updatedConfiguration))
  await expect(spots.getByText('X: 22 mm · Y: 10 mm · Z: 2 mm')).toBeVisible()
  await spots.getByRole('button', { name: 'Configured spot edit', exact: true }).press('Enter')
  await expect(configuredDialog.getByLabel('Spot X (mm)')).toHaveText('22')
  await configuredDialog.getByRole('button', { name: 'Edit technique 1 CV' }).click()
  await expect(configuredDialog.getByRole('spinbutton', { name: 'cycles' })).toHaveValue('8')
  await configuredDialog.getByRole('button', { name: 'Cancel technique', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(configuredDialog).toBeHidden()
  sendUpdate(waferConfigurationKey, waferConfig('wafer_002', 40))
  const wafers = page.getByRole('combobox', { name: 'Wafer ID' })
  await expect(wafers).toHaveText('wafer_002')
  await expect(renamedMarker).toHaveCount(0)
  await expect(map.getByRole('button', { name: 'Session spot wafer_002_measurement_position_1' })).toBeVisible()

  const additionalWafers = Array.from({ length: 12 }, (_, index) => waferConfig(`wafer_${String(index + 3).padStart(3, '0')}`, 10))
  sendUpdate(waferConfigurationKey, JSON.stringify(Object.assign({}, JSON.parse(waferConfig('wafer_002', 40)),
    ...additionalWafers.map((wafer) => JSON.parse(wafer)))))
  await wafers.click()
  const options = page.getByRole('listbox', { name: 'Wafer ID' })
  await expect(options.getByRole('option')).toHaveCount(13)
  expect(await options.evaluate((element) => element.offsetWidth - element.clientWidth)).toBeGreaterThan(8)
  await wafers.press('End')
  await expect.poll(() => options.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await wafers.press('Enter')
  await expect(wafers).toHaveText('wafer_014')

  await page.getByRole('tab', { name: 'Mode 2: Uniform Deposition' }).click()
  await expect(spots.getByRole('heading', { name: 'Session spots (13)' })).toBeVisible()
  await expect(page.getByText('Removed storage spot', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Layout spot drafts' }).getByRole('button', { name: 'Saved spot' })).toBeVisible()
  await map.getByRole('button', { name: 'Session spot wafer_014_measurement_position_1' }).press('Enter')
  await expect(configuredDialog.getByRole('textbox', { name: 'Spot name' })).toHaveValue('wafer_014_measurement_position_1')
  await expect(page.getByRole('dialog', { name: 'Add spot to measurement session', includeHidden: true })).toHaveCount(0)
  await configuredDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  const box = await map.boundingBox()
  if (!box) throw new Error('Wafer map is missing')
  await map.click({ position: { x: box.width * .4, y: box.height * .35 } })
  const spotDialog = page.getByRole('dialog', { name: 'Add spot to measurement session' })
  await spotDialog.getByRole('textbox', { name: 'Spot name' }).fill('Edited spot')
  await expect(spotDialog.getByLabel('Spot Z (mm)')).toHaveValue('2')
  await spotDialog.getByLabel('Spot Z (mm)').fill('3')
  await spotDialog.getByRole('button', { name: 'Edit technique 2 CV' }).click()
  await spotDialog.getByRole('spinbutton', { name: 'cycles' }).fill('7')
  await spotDialog.getByRole('button', { name: 'Apply changes' }).click()
  await spotDialog.getByRole('button', { name: 'Remove technique 1 CA' }).click()
  await spotDialog.getByRole('button', { name: 'Add technique', exact: true }).click()
  await spotDialog.getByRole('combobox', { name: 'Technique name' }).selectOption('EIS')
  await spotDialog.getByRole('spinbutton', { name: 'frequency start' }).fill('-1')
  await spotDialog.getByRole('button', { name: 'Add to sequence' }).click()
  await expect(spotDialog.getByRole('alert')).toContainText('frequency_start must be at least')
  await spotDialog.getByRole('spinbutton', { name: 'frequency start' }).fill('1000')
  await spotDialog.getByRole('spinbutton', { name: 'frequency end' }).fill('2')
  await spotDialog.getByRole('button', { name: 'Add to sequence' }).click()
  await spotDialog.getByRole('button', { name: 'Move technique 2 EIS up' }).click()
  const draftTechniques = spotDialog.getByRole('list', { name: 'Spot techniques' }).getByRole('listitem')
  await expect(draftTechniques.first()).toContainText('1 · EIS')
  await expect(draftTechniques.last()).toContainText('2 · CV')
  await spotDialog.getByRole('button', { name: 'Add to measurement session' }).click()
  await expect(spotDialog).toBeHidden()
  expect(waferWrites[1]).toMatchObject({ label: 'Edited spot', coordinates: { z: 3 } })
  expect(waferWrites[1].position).toBeUndefined()
  expect(savedSpotConfig).toMatchObject({ techniques: [
    { name: 'EIS', parameters: { frequency_start: 1000, frequency_end: 2 } }, { name: 'CV', parameters: { cycles: 7 } },
  ] })
  const addedSpotId = savedSpotIds[0]
  expect(commands).toHaveLength(0)

  await expect(page.getByText('Active technique · CA')).toBeVisible()
  await expect(page.getByText(`Potentiostat · ${queue}`)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit technique 2 CV' })).toBeDisabled()
  sendMetadata()
  await expect(page.getByRole('button', { name: 'Edit technique 2 CV' })).toBeEnabled()
  await map.getByRole('button', { name: 'Session spot Edited spot', exact: true }).click()
  const editSpot = page.getByRole('dialog', { name: 'Edit measurement session spot' })
  const originalSpotConfig = savedSpotConfig
  await editSpot.getByRole('textbox', { name: 'Spot name' }).fill('WAFER_014_MEASUREMENT_POSITION_1')
  await editSpot.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(editSpot.getByRole('alert')).toContainText('already has a session spot with that name')
  await editSpot.getByRole('textbox', { name: 'Spot name' }).fill(' Renamed spot ')
  await editSpot.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(editSpot).toBeHidden()
  expect(savedSpotIds).toEqual([addedSpotId])
  expect(savedSpotConfig).toEqual(originalSpotConfig)
  await expect(spots.getByRole('button', { name: 'Renamed spot', exact: true })).toBeVisible()
  await map.getByRole('button', { name: 'Session spot Renamed spot', exact: true }).click()
  await expect(editSpot.getByRole('textbox', { name: 'Spot name' })).toHaveValue('Renamed spot')
  await editSpot.getByRole('button', { name: 'Edit technique 2 CV' }).click()
  await editSpot.getByRole('spinbutton', { name: 'cycles' }).fill('9')
  await editSpot.getByRole('button', { name: 'Apply changes' }).click()
  await editSpot.getByRole('button', { name: 'Remove technique 1 EIS' }).click()
  await editSpot.getByRole('button', { name: 'Add technique', exact: true }).click()
  await expect(editSpot.getByRole('combobox', { name: 'Technique name' }).getByRole('option')).toHaveCount(1)
  const duration = editSpot.getByRole('spinbutton', { name: 'Duration', exact: true })
  await expect(duration).toHaveValue('45')
  await duration.fill('90')
  await editSpot.getByRole('button', { name: 'Add to sequence' }).click()
  await editSpot.getByRole('button', { name: 'Save changes', exact: true }).click()
  await expect(editSpot).toBeHidden()
  expect(savedSpotIds).toEqual([addedSpotId])
  expect(savedSpotConfig).toEqual({ techniques: [
    { name: 'CV', parameters: { cycles: 9 } }, { name: 'OCV', parameters: { duration: 90 } },
  ] })
  await expect(page.getByRole('button', { name: 'Remove technique 1 CA' })).toBeDisabled()
  await page.getByRole('button', { name: 'Edit technique 2 CV' }).click()
  const editor = page.getByRole('dialog', { name: 'Edit technique 2 · CV' })
  await editor.getByRole('spinbutton', { name: 'cycles' }).fill('5')
  sendUpdate(`${queue}._queue`, JSON.stringify([queued]))
  await expect(page.getByRole('table', { name: 'Technique configuration', includeHidden: true }).locator('tbody tr')).toHaveCount(1)
  await editor.getByRole('button', { name: 'Save parameters' }).click()
  await expect(editor).toBeHidden()
  sendUpdate(`${queue}._queue`, JSON.stringify([{ ...queued, parameters: { cycles: 5 } }]))
  await page.getByRole('button', { name: 'Remove technique 1 CV' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove technique', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toBeHidden()
  expect(commands).toEqual([
    `do queue:_edit ${JSON.stringify({ id: queued.id, parameters: '{"cycles":5}' })}`,
    `do queue:_remove ${JSON.stringify([queued.id])}`,
  ])
  sendUpdate(`${queue}._queue`, '[]')
  await expect(page.getByText('Potentiostat queue is empty.')).toBeVisible()
})
