import { expect, test } from '@playwright/test'
import type { HistorySample, LatestValues, LayoutData } from '../src/api/types'

test('custom graph plots live readings, styles traces, moves, and saves with the layout', async ({ page }) => {
  const baseTime = Date.now()
  const value = (reading: unknown, unit = '') => ({ value: reading, unit, state: 'State.OK', state_str: '' })
  const readings = (potential: number, current: number, argon: number, nitrogen: number): LatestValues => ({
    'potentiostat_biologic_SP200_potential.value': value(potential, 'mV'),
    'potentiostat_biologic_SP200_current.value': value(current, 'mA'),
    'sim_cell_gas_dosing_massflow_contr0.value': value(argon, 'mln/min'),
    'sim_cell_gas_dosing_massflow_contr0._gastype': value('Ar'),
    'sim_cell_gas_dosing_massflow_contr1.value': value(nitrogen, 'mln/min'),
    'sim_cell_gas_dosing_massflow_contr1._gastype': value('N2'),
  })
  const archive = [1800, 1080, 480, 240, 90, 45, 25].flatMap((minutesAgo, index) =>
    Object.entries(readings(100 + index * 10, index, index + 10, index + 20)).map(([key, payload], column) => ({
      key, sample: { ...payload, id: index * 6 + column + 1, timestamp_ms: baseTime - minutesAgo * 60_000 },
    })),
  )
  let push: (timestamp: number, values: LatestValues) => void = () => { throw new Error('The live connection is unavailable') }
  await page.routeWebSocket('**/ws', (socket) => {
    socket.send(JSON.stringify({ type: 'snapshot', values: {} }))
    push = (timestamp_ms, values) => socket.send(JSON.stringify({ type: 'plot_frame', timestamp_ms, values }))
  })
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({ json: { status: 'ok', names: [], data: null } }))
  await page.route('**/api/device_history?**', (route) => {
    const params = new URL(route.request().url()).searchParams
    const keys = params.get('keys')?.split(',') ?? []
    const start = Number(params.get('start_ms') ?? -Infinity)
    const end = Number(params.get('end_ms') ?? Infinity)
    const limit = Number(params.get('limit'))
    const samples: Record<string, HistorySample[]> = {}
    archive.filter(({ key, sample }) => keys.includes(key) && sample.timestamp_ms >= start && sample.timestamp_ms <= end)
      .slice(0, limit).forEach(({ key, sample }) => (samples[key] ??= []).push(sample))
    return route.fulfill({ json: { status: 'ok', samples } })
  })
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {} }))
  await page.addInitScript(() => {
    if (sessionStorage.getItem('selectedLayout')) return
    const layout = { devices: [], valveIcons: [], plots: [], connections: [], decorations: [] }
    sessionStorage.setItem('selectedLayout', 'Measurement Layout')
    sessionStorage.setItem('pendingLayoutRenderMode', 'configure')
    localStorage.setItem('gas_system_layouts', JSON.stringify({ 'Measurement Layout': layout }))
  })

  await page.goto('/system')
  await page.locator('#device-grid').click({ button: 'right', position: { x: 80, y: 55 } })
  await page.getByText('Add customized element', { exact: true }).hover()
  await page.getByRole('button', { name: 'Graph', exact: true }).click()
  const graph = page.getByRole('region', { name: 'Measurement graph' })
  const x = graph.getByLabel('X axis', { exact: true })
  const y = graph.getByLabel('Y axis', { exact: true })
  const chart = graph.getByRole('img', { name: 'Live measurement graph' })
  const axes = ['Potential (V)', 'Current (A)', 'Time', 'Argon flow', 'N2 flow']
  await expect(x.locator('option')).toHaveText(axes)
  await expect(y.locator('option')).toHaveText(axes)
  await expect(graph.getByRole('status')).toHaveText('Waiting for readings for the selected axes')
  push(baseTime, readings(200, 1, 5, 4))
  push(baseTime + 1000, readings(300, 2, 6, 3))
  push(baseTime + 2000, readings(500, 5, 7, 2))
  type Figure = { name: string; visible: boolean; x: number[]; y: number[]; line: { color: string; dash: string } }[]
  const traces = () => chart.evaluate((element) => (element as unknown as { data?: Figure }).data || [])
  await expect.poll(async () => (await traces())[0]?.y).toEqual([0.2, 0.3, 0.5])

  await graph.getByRole('button', { name: 'Add trace' }).click()
  await expect.poll(async () => (await traces())[1]?.y).toEqual([0.001, 0.002, 0.005])
  await y.selectOption('argon')
  await expect(graph.getByRole('button', { name: 'Argon flow (mln/min)', exact: true })).toBeVisible()
  await expect.poll(async () => (await traces())[1]?.y).toEqual([5, 6, 7])
  await y.selectOption('nitrogen')
  const nitrogen = graph.getByRole('button', { name: 'N2 flow (mln/min)', exact: true })
  await expect(nitrogen).toBeVisible()
  await x.selectOption('potential')
  await expect.poll(async () => (await traces())[1]?.x).toEqual([0.2, 0.3, 0.5])

  await nitrogen.click({ button: 'right' })
  const style = page.getByRole('dialog', { name: 'Trace style' })
  await style.getByLabel('Trace color').fill('#12856f')
  await style.getByLabel('Line type').selectOption('dash')
  await expect.poll(async () => (await traces())[1]?.line).toMatchObject({ color: '#12856f', dash: 'dash' })
  await page.keyboard.press('Escape')

  const pointOnLine = await chart.locator('.trace .js-line').first().evaluate((element) => {
    const path = element as SVGPathElement
    const point = path.getPointAtLength(path.getTotalLength() * 0.45)
    const screen = new DOMPoint(point.x, point.y).matrixTransform(path.getScreenCTM()!)
    return { x: screen.x, y: screen.y }
  })
  await page.mouse.click(pointOnLine.x, pointOnLine.y, { button: 'right' })
  await expect(style).toBeVisible()
  await expect(style).toContainText('Potential (V)')
  await page.keyboard.press('Escape')

  const potential = graph.getByRole('button', { name: 'Potential (V)', exact: true })
  await expect(potential).toHaveAttribute('aria-pressed', 'true')
  await nitrogen.click()
  await expect(nitrogen).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(async () => (await traces()).map((trace) => trace.visible)).toEqual([true, false])
  await potential.click()
  await expect(graph.getByRole('status')).toHaveText('All traces are hidden')
  await potential.click()
  await nitrogen.click()
  await expect.poll(async () => (await traces())[1]?.y).toEqual([4, 3, 2])

  const presets = graph.getByRole('group', { name: 'Range presets' })
  await expect(presets.getByRole('button', { name: '20 min', exact: true })).toHaveAttribute('aria-pressed', 'true')
  for (const [name, count] of [['1 hour', 5], ['2 hours', 6], ['6 hours', 7], ['12 hours', 8], ['24 hours', 9], ['All', 10]] as const) {
    const preset = presets.getByRole('button', { name, exact: true })
    await preset.click()
    await expect(preset).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => (await traces())[1]?.y.length).toBe(count)
  }
  const rangeStart = graph.getByRole('slider', { name: 'Range start' })
  const rangeEnd = graph.getByRole('slider', { name: 'Range end' })
  const track = await rangeStart.boundingBox()
  if (!track) throw new Error('The range slider is out of view')
  const sliderY = track.y + track.height / 2
  async function dragThumb(from: number, to: number) {
    await page.mouse.move(track!.x + from, sliderY)
    await page.mouse.down()
    await page.mouse.move(track!.x + to, sliderY, { steps: 8 })
    await page.mouse.up()
  }
  await dragThumb(9, track.width * 0.6)
  await dragThumb(track.width - 9, track.width * 0.9)
  expect(Number(await rangeStart.inputValue())).toBeGreaterThan(baseTime - 13 * 3600_000)
  expect(Number(await rangeEnd.inputValue())).toBeLessThan(baseTime - 2 * 3600_000)
  await expect.poll(async () => (await traces())[1]?.y).toEqual([22, 23])
  await expect.poll(async () => (await traces())[1]?.x).toEqual([0.12, 0.13])
  const fixedEnd = await rangeEnd.inputValue()
  push(baseTime + 3000, readings(600, 6, 8, 1))
  // A fixed range keeps the selected archive window while new readings arrive.
  await expect(presets.getByRole('button', { pressed: true })).toHaveCount(0)
  await expect(rangeEnd).toHaveValue(fixedEnd)
  await presets.getByRole('button', { name: '20 min', exact: true }).click()
  await expect.poll(async () => (await traces())[1]?.y).toEqual([4, 3, 2, 1])
  await nitrogen.click()

  const grip = await graph.getByLabel('Move graph', { exact: true }).boundingBox()
  const before = await graph.boundingBox()
  if (!grip || !before) throw new Error('The graph is out of view')
  await page.mouse.move(grip.x + 35, grip.y + 15)
  await page.mouse.down()
  await page.mouse.move(grip.x + 85, grip.y + 46, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await graph.boundingBox())!.x - before.x)).toBe(50)
  await expect.poll(async () => Math.round((await graph.boundingBox())!.y - before.y)).toBe(31)

  await page.getByRole('button', { name: 'Save layout', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  await expect(page.getByRole('dialog')).toContainText('saved locally')
  await page.getByRole('dialog').getByRole('button', { name: 'OK' }).click()
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('gas_system_layouts') || '{}')['Measurement Layout'] as LayoutData)
  expect(saved.decorations[0]).toMatchObject({ type: 'measurement_graph', measurementGraph: { x: 'potential', traces: [
    { y: 'potential' }, { y: 'nitrogen', color: '#12856f', line: 'dash', hidden: true },
  ] } })

  await page.evaluate(() => sessionStorage.setItem('pendingLayoutRenderMode', 'connect'))
  await page.reload()
  await expect(page.locator('#main-panel')).toHaveClass(/gui-fullscreen/)
  await expect(x).toHaveValue('potential')
  const savedNitrogen = graph.getByRole('button', { name: 'N2 flow', exact: true })
  await expect(savedNitrogen).toHaveAttribute('aria-pressed', 'false')
  await savedNitrogen.click({ button: 'right' })
  await expect(style.getByLabel('Line type')).toHaveValue('dash')
  await style.getByLabel('Line type').selectOption('dot')
  await expect.poll(async () => (await traces())[1]?.line.dash).toBe('dot')
})
