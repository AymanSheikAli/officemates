import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inspect } from '../../src/cli/up-plan'
import { HubDb } from '../../src/hub/db'
import { type MachineConfig, MachineConfigSchema, saveMachineConfig } from '../../src/shared/config'
import { deviceIdFor, generateKeyPair } from '../../src/shared/crypto'
import { homePaths } from '../../src/shared/paths'

describe('officemates up --force', () => {
  let root: string
  let home: string
  let dataDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'om-plan-'))
    home = join(root, 'home')
    dataDir = join(root, 'hub')
    const db = HubDb.open(dataDir, { create: true })
    db.setMeta('hub_id', 'h_here')
    db.close()
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** This computer joined that office at that time. */
  function joined(hubId: string, pairedAt: number): MachineConfig {
    const { publicKey } = generateKeyPair()
    const config = MachineConfigSchema.parse({
      version: 1,
      hubUrl: 'http://127.0.0.1:9',
      hubId,
      hubPublicKey: generateKeyPair().publicKey,
      deviceId: deviceIdFor(publicKey),
      name: 'box',
      pairedAt,
    })
    saveMachineConfig(homePaths(home).config, config)
    return config
  }
  const look = () => inspect(home, dataDir, true)

  it('starts over when this computer joined before the command was started', async () => {
    const config = joined('h_here', Math.floor(performance.timeOrigin) - 1)
    expect(await look()).toEqual({ home, dataDir, startsOver: true, leaves: config, officeId: 'h_here' })
  })

  it('has nothing left to do when another command just did it', async () => {
    const config = joined('h_here', Date.now())
    expect(await look()).toEqual({ home, dataDir, startsOver: false, machine: config, officeId: 'h_here' })
  })

  it('leaves an office elsewhere, however short ago this computer joined it', async () => {
    const config = joined('h_elsewhere', Date.now())
    expect(await look()).toEqual({ home, dataDir, startsOver: true, leaves: config, officeId: 'h_here' })
  })

  it('starts over when the clock was ahead at the time of joining', async () => {
    joined('h_here', Date.now() + 3_600_000)
    expect(await look()).toMatchObject({ startsOver: true })
  })
})
