import { expect, test } from '@playwright/test'

test('shows only backend-confirmed node addresses even with a stale browser cache', async ({ page }) => {
  const staleAddr = '172.20.0.1:10819'
  const currentAddr = 'host.docker.internal:10829'
  await page.addInitScript((addr) => {
    localStorage.setItem('runtime_node_addrs', JSON.stringify({ current_device: addr, missing_device: addr }))
  }, staleAddr)
  await page.route('**/c/device_params.json', (route) => route.fulfill({ json: {
    current_device: { module_name: 'Current device' },
    missing_device: { module_name: 'Missing device' },
  } }))
  await page.route('http://127.0.0.1:5174/api/**', (route) => route.fulfill({ json: { status: 'ok', names: [] } }))
  await page.route('**/api/node_for_device', async (route) => {
    const { device } = route.request().postDataJSON()
    if (device === 'current_device') {
      await route.fulfill({ json: { status: 'ok', addr: currentAddr } })
    } else {
      await route.fulfill({ status: 404, json: { error: 'not found' } })
    }
  })
  await page.routeWebSocket('**/ws', (socket) => socket.send(JSON.stringify({ type: 'snapshot', values: {} })))

  await page.goto('/')
  const table = page.getByRole('table')
  await expect(table.getByRole('row').filter({ hasText: 'Current device' })).toContainText(currentAddr)
  await expect(table.getByRole('row').filter({ hasText: 'Missing device' })).toContainText('Unavailable')
  await expect(page.locator('#available-devices-box')).not.toContainText(staleAddr)
})
