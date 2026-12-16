import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const port = process.argv[2] ?? '3000'
if (process.argv.length > 3 || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
  console.error('Usage: node scripts/smoke-browser.mjs [local-app-port]')
  process.exit(2)
}

const app = `http://127.0.0.1:${port}`
const exampleName = '01-sequential-scan'
const example = new URL(`../examples/plans/${exampleName}.json`, import.meta.url)
const { title, plan, query } = JSON.parse(readFileSync(example))
const expected = ['Sort', 'Seq Scan']
const binary = process.env.CHROMEWEBDRIVER
  ? join(process.env.CHROMEWEBDRIVER, 'chromedriver')
  : 'chromedriver'
const driver = spawn(binary, ['--port=0'], { stdio: ['ignore', 'pipe', 'inherit'] })
driver.stdout.pipe(process.stdout, { end: false })

async function driverEndpoint() {
  const lines = createInterface({ input: driver.stdout, signal: AbortSignal.timeout(6000) })
  let spawnError
  driver.once('error', error => {
    spawnError = error
    lines.close()
  })
  for await (const line of lines) {
    const port = line.match(/ChromeDriver was started successfully on port (\d+)/)?.[1]
    if (port) return `http://127.0.0.1:${port}`
  }
  throw spawnError ?? new Error('ChromeDriver did not start within 6 seconds')
}

async function smoke(endpoint) {
  async function command(method, path, body) {
    const res = await fetch(endpoint + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(path === '/session' ? 30000 : 8000),
    })
    const { value } = await res.json()
    assert.ok(res.ok, `${method} ${path}: ${value?.message ?? res.status}`)
    return value
  }

  const { sessionId } = await command('POST', '/session', {
    capabilities: {
      alwaysMatch: {
        browserName: 'chrome',
        pageLoadStrategy: 'eager',
        'goog:chromeOptions': {
          ...(process.env.CHROME_BIN ? { binary: process.env.CHROME_BIN } : {}),
          args: [
            '--headless=new', '--disable-dev-shm-usage', '--window-size=1440,1000',
            ...(process.env.RUNNER_ENVIRONMENT === 'github-hosted' ? ['--no-sandbox'] : []),
          ],
        },
      },
    },
  })
  const session = `/session/${sessionId}`
  async function render(path) {
    await command('POST', session + '/url', { url: app + path })
    const deadline = Date.now() + 8000
    let rendered
    do {
      rendered = await command('POST', session + '/execute/sync', {
        script: `
          return {
            title: document.querySelector('h5')?.innerText,
            nodes: Array.from(document.querySelectorAll('.plan-node h4'))
              .filter(el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
              .filter(el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0)
              .map(el => el.innerText.trim().replace(/\\s+/g, ' ')),
            alerts: Array.from(document.querySelectorAll('.alert-danger'), el => el.innerText)
          }
        `,
        args: [],
      })
      if (rendered.title === title && expected.every((name) => rendered.nodes.includes(name))) {
        console.log(`${path}: rendered ${rendered.nodes.join(', ')}`)
        return
      }
      await delay(200)
    } while (Date.now() < deadline)
    assert.fail(`${path}: expected visible ${expected.join(' and ')} nodes, got ${JSON.stringify(rendered)}`)
  }

  try {
    await render(`/example/${exampleName}`)
    const response = await fetch(app + '/api/plans', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, plan, query }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (response.status !== 201) {
      assert.fail(`Save example returned HTTP ${response.status}: ${await response.text()}`)
    }
    const { id, deleteKey } = await response.json()
    assert.match(id, /^[0-9a-f-]{36}$/)
    try {
      await render(`/plan/${id}`)
    } finally {
      const deleted = await fetch(app + '/api/plans/' + id, {
        method: 'DELETE',
        headers: { 'x-delete-key': deleteKey },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(deleted.status, 204, 'Delete saved example')
    }
  } finally {
    await command('DELETE', session)
  }
}

try {
  await smoke(await driverEndpoint())
} finally {
  driver.kill()
}
