import { expect, test } from '@playwright/test'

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
    })
  }
}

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
  const waferConfig = (wafer: string, x: number) => JSON.stringify({
    [wafer]: { measurement_positions: {
      measurement_position_1: { coordinates: { x, y: 10, z: 2 }, measurement_protocol: protocol },
    } },
  })
  const reading = (value: string) => ({ value, unit: '', state: 'State.OK', state_str: '' })
  const running = { id: 'item-running', technique: 'CA', parameters: { cycles: 1 }, state: 'running' }
  const queued = { id: 'item-pending', technique: 'CV', parameters: { cycles: 3 }, state: 'queued' }
  const values: Record<string, ReturnType<typeof reading>> = {
    [`${storage}._wafer_configuration`]: reading(waferConfig('wafer_001', 20)),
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
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: { [storage]: devices[storage] } }))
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
      const configuration = JSON.parse(values[`${storage}._wafer_configuration`].value)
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
      sendUpdate(`${storage}._wafer_configuration`, serialized)
      await route.fulfill({ json: { status: 'ok', position, configuration: serialized } })
      return
    }
    await route.fulfill({ json: path === '/api/latest_values' ? values
      : path === '/api/node_for_device' ? { status: 'ok', addr: 'sim:10767' }
      : { status: 'ok', names: [], files: [], data: null } })
  })
  const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [{
    id: 'wafer', type: 'wafer_measurement_tab', left: '20px', top: '20px', width: '800px', height: '650px',
    waferMeasurement: { potentiostatDevice: 'potentiostat_biologic_SP200', sessions: { legacy: {
      waferId: 'old_wafer', spotLabel: 'Saved spot', capturedAt: '2026-11-17T10:00:00Z',
      argonFlow: null, nitrogenFlow: null, flowUnit: '', techniqueConfig: null, activeTechnique: '',
    } } },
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
  const updatedConfiguration = JSON.parse(values[`${storage}._wafer_configuration`].value)
  updatedConfiguration.wafer_001.measurement_positions.measurement_position_1.coordinates.x = 22
  sendUpdate(`${storage}._wafer_configuration`, JSON.stringify(updatedConfiguration))
  await expect(spots.getByText('X: 22 mm · Y: 10 mm · Z: 2 mm')).toBeVisible()
  await spots.getByRole('button', { name: 'Configured spot edit', exact: true }).press('Enter')
  await expect(configuredDialog.getByLabel('Spot X (mm)')).toHaveText('22')
  await configuredDialog.getByRole('button', { name: 'Edit technique 1 CV' }).click()
  await expect(configuredDialog.getByRole('spinbutton', { name: 'cycles' })).toHaveValue('8')
  await configuredDialog.getByRole('button', { name: 'Cancel technique', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(configuredDialog).toBeHidden()
  sendUpdate(`${storage}._wafer_configuration`, waferConfig('wafer_002', 40))
  const wafers = page.getByRole('combobox', { name: 'Wafer ID' })
  await expect(wafers).toHaveText('wafer_002')
  await expect(renamedMarker).toHaveCount(0)
  await expect(map.getByRole('button', { name: 'Session spot wafer_002_measurement_position_1' })).toBeVisible()

  const additionalWafers = Array.from({ length: 12 }, (_, index) => waferConfig(`wafer_${String(index + 3).padStart(3, '0')}`, 10))
  sendUpdate(`${storage}._wafer_configuration`, JSON.stringify(Object.assign({}, JSON.parse(waferConfig('wafer_002', 40)),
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
