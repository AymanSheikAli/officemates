/// <reference lib="dom" />
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { type Browser, expect, type Locator, type Page, test } from '@playwright/test'
import { startHub } from '../src/hub'
import { newApprovalId } from '../src/shared/ids'
import { silentLogger } from '../src/shared/log'
import { type ApprovalField, MCP_PATH } from '../src/shared/protocol'
import { Device } from './devices'
import { freshLoginUrl, ROOT, signIn, startUiHub, type UiHub, watchConsole } from './hub'

// The page with a real hub and machines that pair with real keys and speak the real protocol. What a person
// does here has to arrive on the machines, and the other way round.

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Chats and settings' })
const title = (page: Page, name: string): Locator =>
  page.getByRole('main').getByRole('heading', { level: 1, name, exact: true })
const chat = (page: Page): Locator => page.getByRole('region', { name: 'Messages' })
const lost = (page: Page): Locator => page.locator('.strip.lost')

async function write(page: Page, text: string): Promise<void> {
  const box = page.locator('.composer textarea')
  await box.pressSequentially(text)
  await box.press('Enter')
  await expect(box).toHaveValue('')
}

/** Every test has an office of its own, with the machines it asks for. */
const office = test.extend<{ hub: UiHub; machine: (name: string, version?: string) => Promise<Device> }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads what a fixture needs from this pattern
  hub: async ({}, use) => {
    const hub = await startUiHub()
    await use(hub)
    await hub.close()
  },
  machine: async ({ hub }, use) => {
    const all: Device[] = []
    await use(async (name, version) => {
      const d = await Device.online(hub, name, version ? { version } : {})
      all.push(d)
      return d
    })
    for (const d of all) await d.stop()
  },
})

async function inAnotherBrowser(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext()
  try {
    await run(await context.newPage())
  } finally {
    await context.close()
  }
}

office(
  'a sign-in link is spent by the button, once, and never stays in the address',
  async ({ page, hub, browser }) => {
    const link = hub.loginUrl()
    // Opening it is not enough: a page that sends somebody here must not use up the link.
    await page.goto(link)
    await expect(page.getByText('This link signs in one browser, and works once.')).toBeVisible()
    expect(page.url()).toBe(`${hub.url}/`)
    await page.goto('about:blank')
    await page.goto(link)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(title(page, 'Team chat')).toBeVisible()
    expect(page.url()).not.toContain('t=')

    await inAnotherBrowser(browser, async (other) => {
      await other.goto(link)
      await other.getByRole('button', { name: 'Sign in' }).click()
      await expect(other.getByRole('alert')).toContainText('already used')
      // Another link can be pasted instead.
      await other.getByLabel('Or paste a sign-in link').fill(hub.loginUrl())
      await other.getByRole('button', { name: 'Sign in' }).click()
      await expect(title(other, 'Team chat')).toBeVisible()
    })
    await inAnotherBrowser(browser, async (other) => {
      await other.goto(`${hub.url}/login#t=not-a-link-this-hub-made-0000`)
      await other.getByRole('button', { name: 'Sign in' }).click()
      await expect(other.getByRole('alert')).toContainText('not from this office')
    })
  },
)

office(
  'a tagged agent gets the message and answers in the chat; the others hear nothing',
  async ({ page, hub, machine }) => {
    const problems = watchConsole(page)
    const laptop = await machine('laptop')
    const server = await machine('build-server')
    const alice = await laptop.agent('alice', { role: 'Frontend', cwd: '/work/web' })
    await server.agent('carol', { role: 'Release' })
    await signIn(page, hub)

    await write(page, '@alice what are you working on?')
    const got = await laptop.delivered('@alice what are you working on?')
    expect(got.recipients).toEqual([alice.agentId])
    expect(got.envelope.from.kind).toBe('operator')
    const mine = chat(page).locator('.msg.mine')
    await expect(mine.locator('.receipt')).toHaveText('Received by alice.')
    laptop.ack(got.envelope.id)
    await expect(mine.locator('.receipt')).toHaveText('Read by alice.')

    laptop.status(alice.agentId, { state: 'working', activity: { kind: 'edit', label: 'src/Cart.tsx' } })
    await expect(page.locator('.still-to-answer')).toContainText('alice is working: editing Cart.tsx')
    await laptop.answer(alice.agentId, 'The **cart page**. Two tests left.', got.envelope.id)
    const answer = chat(page).locator('.msg', { hasText: 'Two tests left.' })
    await expect(answer).toContainText('alice')
    await expect(answer.locator('strong')).toHaveText('cart page')
    await expect(page.locator('.still-to-answer')).toHaveCount(0)
    expect(server.frames.filter((f) => f.t === 'msg.deliver')).toEqual([])

    // The next message goes on with whom the last one was to, and says so. "@everyone" reaches all of them.
    await expect(page.locator('.recipients')).toContainText('alice')
    await write(page, 'Thanks!')
    await laptop.delivered('Thanks!')
    await write(page, '@everyone good morning')
    await laptop.delivered('@everyone good morning')
    await server.delivered('@everyone good morning')
    expect(server.frames.filter((f) => f.t === 'msg.deliver')).toHaveLength(1)
    expect(problems).toEqual([])
  },
)

const command = (text: string): ApprovalField[] => [
  { name: 'command', value: text, length: text.length, truncated: false, redacted: false },
]

office('the decision on a command reaches the machine that asked', async ({ page, hub, machine }) => {
  const server = await machine('build-server')
  const carol = await server.agent('carol')
  await signIn(page, hub)
  const ask = async (text: string, inWindow = false) => {
    const approvalId = newApprovalId()
    await server.request({
      t: 'approval.request',
      approval: {
        approvalId,
        agentId: carol.agentId,
        kind: 'blocking',
        tool: 'Bash',
        summary: 'Restart the API',
        detail: text,
        fields: command(text),
        complete: true,
        reasons: ['Changes a running system'],
        expiresAt: Date.now() + (inWindow ? 12 * 60 : 5) * 60_000,
        ...(inWindow ? { inWindow } : {}),
      },
    })
    return approvalId
  }
  const card = page.getByRole('region', { name: /^Approval needed/ })

  const first = await ask('kubectl rollout restart deploy/api')
  await expect(card).toContainText('carol on build-server wants to run a command')
  await expect(card.locator('.exact')).toContainText('kubectl rollout restart deploy/api')
  await card.getByRole('button', { name: 'Allow once' }).click()
  await expect(server.waitFrame('approval.decision', (f) => f.approvalId === first)).resolves.toMatchObject({
    decision: 'allow',
  })
  await expect(card).toHaveCount(0)

  // An agent that stops waiting takes its question back.
  const second = await ask('kubectl delete pod api-1')
  await expect(card).toHaveCount(1)
  server.link?.send({ t: 'approval.cancel', approvalId: second })
  await expect(card).toHaveCount(0)

  const third = await ask('kubectl delete namespace shop')
  await card.getByRole('button', { name: 'Deny' }).click()
  await expect(server.waitFrame('approval.decision', (f) => f.approvalId === third)).resolves.toMatchObject({
    decision: 'deny',
  })
  await expect(card).toHaveCount(0)

  // The session has a window that asks the same question: there is no hurry, and the first answer counts.
  const fourth = await ask('npm publish', true)
  await expect(card).toContainText('Its own window on build-server asks as well. The first answer counts.')
  await expect(card).not.toContainText(/ left$/m)
  server.link?.send({ t: 'approval.cancel', approvalId: fourth })
  await expect(card).toHaveCount(0)
  const fifth = await ask('npm publish --dry-run', true)
  await card.getByRole('button', { name: 'Allow once' }).click()
  await expect(server.waitFrame('approval.decision', (f) => f.approvalId === fifth)).resolves.toMatchObject({
    decision: 'allow',
  })
})

office('a meeting brings agents of two computers together', async ({ page, hub, machine }) => {
  const laptop = await machine('laptop')
  const server = await machine('build-server')
  const alice = await laptop.agent('alice')
  const carol = await server.agent('carol')
  await signIn(page, hub)
  await nav(page).getByRole('button', { name: 'Start a meeting' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start a meeting' })
  await dialog.getByLabel('What is it about?').fill('Release plan')
  await dialog.getByRole('checkbox', { name: /alice/ }).check()
  await dialog.getByRole('checkbox', { name: /carol/ }).check()
  await dialog.getByRole('button', { name: 'Start' }).click()
  await expect(title(page, 'Release plan')).toBeVisible()
  const { meeting } = await laptop.waitFrame('meeting.update', (f) => f.meeting.topic === 'Release plan')
  const agents = meeting.members.filter((m) => m.kind === 'agent').map((m) => m.id)
  expect(agents.sort()).toEqual([alice.agentId, carol.agentId].sort())

  const room = { kind: 'room' as const, roomId: meeting.meetingId }
  await laptop.say(alice.agentId, room, 'The cart page is ready.')
  await expect(chat(page)).toContainText('The cart page is ready.')
  await write(page, 'Then ship it after the tests.')
  await laptop.delivered('Then ship it after the tests.')
  await server.delivered('Then ship it after the tests.')

  await page.getByRole('main').getByRole('button', { name: 'End', exact: true }).click()
  await laptop.waitFrame('meeting.update', (f) => f.meeting.status === 'ended')
  await expect(page.getByRole('main')).toContainText('This meeting is over.')
})

office('a pause holds every message until somebody resumes', async ({ page, hub, machine }) => {
  const laptop = await machine('laptop')
  await laptop.agent('alice')
  await signIn(page, hub)
  await nav(page)
    .getByRole('button', { name: /^Pause/ })
    .click()
  const strip = page.locator('.strip.paused')
  await expect(strip).toContainText('Your AIs are paused.')
  await laptop.waitFrame('control', (f) => f.action === 'pause')
  await write(page, 'Read this later.')
  await expect(chat(page)).toContainText('Read this later.')
  await page.waitForTimeout(600)
  expect(laptop.frames.filter((f) => f.t === 'msg.deliver')).toEqual([])
  await strip.getByRole('button', { name: 'Resume' }).click()
  await laptop.delivered('Read this later.')
  await expect(strip).toHaveCount(0)
})

office('an empty office: connect a computer, let it in, and say hello', async ({ page, hub }) => {
  const problems = watchConsole(page)
  await signIn(page, hub)
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Connect/ })
    .first()
    .click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /Claude Code/ })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Connect Claude Code' })
  const line = dialog.locator('code', { hasText: 'officemates join' })
  const code = /join \S+ (\S+)/.exec((await line.textContent()) ?? '')?.[1]
  if (!code) throw new Error('no code in the command')

  const laptop = new Device(hub, 'laptop')
  try {
    await laptop.pair(code)
    await expect(dialog).toContainText('laptop')
    await dialog.getByRole('button', { name: 'It is the same, let it in' }).click()
    await laptop.connect()
    await expect(dialog).toContainText('Start Claude Code there')
    await laptop.agent('alice', { role: 'Frontend' })
    await expect(dialog).toContainText('alice')
    await dialog.getByRole('button', { name: 'Say hello' }).click()
    await expect(title(page, 'alice')).toBeVisible()
    // A greeting is written already; one key sends it.
    await page.locator('.composer textarea').press('Enter')
    await laptop.delivered('Hi! What are you working on?')
  } finally {
    await laptop.stop()
  }
  expect(problems).toEqual([])
})

office(
  'an office with a computer and no agent yet says what is left to do',
  async ({ page, hub, machine }) => {
    await machine('laptop')
    await signIn(page, hub)
    const main = page.getByRole('main')
    await expect(main.getByRole('heading', { name: 'laptop is connected.' })).toBeVisible()
    await expect(main).toContainText('1 computer connected')
    await expect(main).toContainText(
      'Start Claude Code in a project, or restart sessions that are already open.',
    )
    await main.getByRole('button', { name: 'Connect another computer or app' }).click()
    await expect(page.getByRole('dialog', { name: 'What do you want to connect?' })).toBeVisible()
  },
)

office('an office with one app that does not listen says how to call it in', async ({ page, hub }) => {
  await signIn(page, hub)
  await page.goto(`${hub.url}/#/settings/apps`)
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Connect/ })
    .first()
    .click()
  const dialog = page.getByRole('dialog', { name: 'Connect another AI app' })
  await dialog.getByText('Codex', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Create the connection' }).click()
  await expect(dialog).toContainText('omk_')
  await page.keyboard.press('Escape')
  await nav(page).getByRole('link', { name: 'Team chat' }).click()
  await expect(page.getByRole('main')).toContainText(
    'codex is not listening. Write “Join the office.” in it, and it shows up here.',
  )
})

office('another AI app connects over MCP and talks in the chat', async ({ page, hub }) => {
  await signIn(page, hub)
  await page.goto(`${hub.url}/#/settings/apps`)
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Connect/ })
    .first()
    .click()
  const dialog = page.getByRole('dialog', { name: 'Connect another AI app' })
  await dialog.getByText('Codex', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Create the connection' }).click()
  await expect(dialog).toContainText('omk_')
  const token = /omk_[A-Za-z0-9_-]+/.exec((await dialog.textContent()) ?? '')?.[0]
  if (!token) throw new Error('no token in the dialog')

  const app = new Client({ name: 'codex', version: '1.0' })
  await app.connect(
    new StreamableHTTPClientTransport(new URL(MCP_PATH, hub.url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  )
  try {
    const tools = (await app.listTools()).tools.map((t) => t.name)
    expect(tools.length).toBeGreaterThan(2)
    await expect(dialog).toContainText('Write this in the app')
    await page.keyboard.press('Escape')
    await nav(page).getByRole('link', { name: 'Team chat' }).click()
    await expect(nav(page).getByRole('link', { name: /codex/ })).toBeVisible()
    await write(page, '@codex are you there?')
    const read = await app.callTool({ name: 'inbox', arguments: {} })
    expect(JSON.stringify(read.content)).toContain('are you there?')
    await app.callTool({ name: 'send', arguments: { to: 'operator', text: 'Yes, ready.' } })
    await expect(chat(page)).toContainText('Yes, ready.')
  } finally {
    await app.close()
  }
})

office(
  'sign-in settings: a link for another device, who is signed in, and open codes',
  async ({ page, hub, browser }) => {
    hub.handle.createInvite()
    await signIn(page, hub)
    await nav(page).getByRole('link', { name: 'Settings' }).click()
    await page.getByRole('link', { name: 'Sign-in' }).click()
    await page.getByRole('button', { name: 'Make a sign-in link' }).click()
    const link = (await page.locator('code', { hasText: '/login#t=' }).textContent())?.trim() ?? ''
    expect(link.startsWith(`${hub.url}/login#t=`)).toBe(true)
    await expect(page.getByText(/^Good for 9:/)).toBeVisible()

    await inAnotherBrowser(browser, async (phone) => {
      await phone.goto(link)
      await phone.getByRole('button', { name: 'Sign in' }).click()
      await expect(title(phone, 'Team chat')).toBeVisible()
      await page.reload()
      await page.getByRole('button', { name: 'Sign out the other browser' }).click()
      await expect(phone.getByRole('alert')).toContainText('You were signed out.')
    })
    await page.getByRole('button', { name: 'Cancel it' }).click()
    await expect(page.getByRole('button', { name: 'Cancel it' })).toHaveCount(0)
  },
)

const ONLY_HERE = 'Only this computer can reach the office right now.'

office('an address that works only here says so before it is copied', async ({ page, hub }) => {
  await signIn(page, hub)
  const notice = page.locator('.only-here')
  await page.goto(`${hub.url}/#/settings/sign-in`)
  await expect(notice).toHaveCount(0)
  await page.getByRole('button', { name: 'Make a sign-in link' }).click()
  await expect(notice).toContainText(ONLY_HERE)
  await expect(
    notice.getByRole('link', { name: 'How to open it to other computers and phones' }),
  ).toHaveAttribute('href', /docs\/self-hosting\.md$/)
  const link = page.getByRole('region', { name: 'Sign-in link' })
  expect((await notice.boundingBox())?.y ?? 0).toBeLessThan((await link.boundingBox())?.y ?? 0)
  await expect(link.getByRole('button', { name: 'Copy' })).not.toHaveClass(/primary/)

  await nav(page).getByRole('button', { name: 'Connect an AI' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /^Claude Code/ }).click()
  await expect(dialog.locator('.only-here')).toContainText(ONLY_HERE)
  const command = dialog.getByRole('region', { name: 'Command to run on the computer' })
  await expect(command.getByRole('button', { name: 'Copy' })).not.toHaveClass(/primary/)
})

office('a switch shows what the office confirmed, not what was clicked', async ({ page, hub }) => {
  // Everything gets through but these two, as when a connection is about to break.
  await page.routeWebSocket(/\/ws\/ui/, (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (!/"t":"(control|policy\.set)"/.test(String(m))) server.send(m)
    })
  })
  await signIn(page, hub)
  await page.goto(`${hub.url}/#/settings/safety`)
  const pause = page.getByRole('switch', { name: 'Pause everything' })
  await expect(pause).toBeEnabled()
  await pause.click()
  await expect(pause).not.toBeChecked()
  await expect(pause).toHaveAttribute('aria-checked', 'false')
  const trust = page.getByRole('group', { name: 'What you write in the chat counts as' })
  await trust.getByRole('radio', { checked: false }).click()
  await expect(trust.getByRole('radio', { checked: true })).toHaveCount(1)
  await expect(trust.locator('label.on').getByRole('radio')).toBeChecked()
})

office(
  'the names above a message of your own stay on the screen of a phone',
  async ({ page, hub, machine }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const computers = ['macbook-pro', 'frankfurt-server', 'build-server']
    for (const name of computers) await (await machine(name)).agent('backend')
    await signIn(page, hub)
    await write(page, `${computers.map((c) => `@backend@${c}`).join(' ')} who has the lock?`)
    const label = page.locator('.msg.mine .by')
    await expect(label).toContainText(/^to backend@.+, backend@.+ and backend@/)
    // In full, over more than one line.
    expect(await label.locator('.to').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      0,
    )
    const [box, room] = [await label.boundingBox(), await page.getByRole('main').boundingBox()]
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(room?.x ?? 0)
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual((room?.x ?? 0) + (room?.width ?? 0))
  },
)

office(
  'a page that was open while the office was updated says so, and a reload keeps the text',
  async ({ page, hub, machine }) => {
    await (await machine('laptop')).agent('alice')
    const open: { close(): Promise<void> }[] = []
    let version: string | undefined
    await page.routeWebSocket(/\/ws\/ui/, (ws) => {
      open.push(ws)
      ws.connectToServer().onMessage((m) => {
        const frame = JSON.parse(String(m))
        if (version && frame.t === 'snapshot') frame.hub.version = version
        ws.send(JSON.stringify(frame))
      })
    })
    await signIn(page, hub)
    const box = page.locator('.composer textarea')
    const line = page.locator('.strip.outdated')
    await box.fill('half a sentence')
    await expect(line).toHaveCount(0)

    version = '99.0.0'
    await open.at(-1)?.close()
    await expect(line).toContainText('The office was updated.', { timeout: 15_000 })
    // The notices of the page begin below it.
    await page.setViewportSize({ width: 360, height: 740 })
    const bottom = async (at: Locator) => {
      const b = await at.boundingBox()
      return (b?.y ?? 0) + (b?.height ?? 0)
    }
    await expect
      .poll(async () => ((await page.locator('.notices').boundingBox())?.y ?? 0) - (await bottom(line)))
      .toBeCloseTo(8, 0)

    version = undefined
    await line.getByRole('button', { name: 'Reload' }).click()
    await expect(title(page, 'Team chat')).toBeVisible()
    await expect(line).toHaveCount(0)
    await expect(box).toHaveValue('half a sentence')

    // Installed, but the office was not started again: a reload would not help, so none is offered.
    version = '0.1.0'
    await open.at(-1)?.close()
    await expect(line).toContainText('still runs an older version', { timeout: 15_000 })
    await expect(line.getByRole('button')).toHaveCount(0)
  },
)

office('a computer with an older version is named, not ignored', async ({ page, hub, machine }) => {
  const old = await machine('old-server', '0.1.0')
  await old.agent('keeper')
  await signIn(page, hub)
  await write(page, '@keeper are you there?')
  await expect(page.locator('.still-to-answer')).toContainText(
    'keeper gets your messages but cannot answer here: old-server runs Officemates 0.1.0',
  )
})

test('the page says when the hub is gone, and comes back by itself', async ({ page }) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'om-e2e-restart-'))
  const start = (port: number) =>
    startHub({
      port,
      host: '127.0.0.1',
      dataDir,
      webDir: join(ROOT, 'dist', 'web'),
      logger: silentLogger,
    })
  let hub = await start(0)
  const { port } = hub
  try {
    await signIn(page, { loginUrl: () => freshLoginUrl(hub) })
    await expect(lost(page)).toHaveCount(0)
    await page.goto(`${hub.url}/#/settings/safety`)
    const pause = page.getByRole('switch', { name: 'Pause everything' })
    await expect(pause).toBeEnabled()
    await hub.close()
    await expect(lost(page)).toContainText('The connection to the office is gone.')
    await expect(pause).toBeDisabled()
    await expect(page.getByRole('radio').first()).toBeDisabled()
    hub = await start(port)
    await expect(lost(page)).toHaveCount(0, { timeout: 25_000 })
    await pause.click()
    await expect(pause).toBeChecked()
    await page.goto(`${hub.url}/#/`)
    await expect(title(page, 'Team chat')).toBeVisible()
  } finally {
    await hub.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
