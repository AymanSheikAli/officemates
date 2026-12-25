import type { KeyObject } from 'node:crypto'
import { type ClientInfo, detectVendor } from '../mcp/client-info'
import { loadPrivateKey, signObject } from '../shared/crypto'
import { OfficematesError } from '../shared/errors'
import { type HubToDeviceFrame, LINK_PLATFORM, type LinkInfo } from '../shared/protocol'
import { cleanLine } from '../shared/text'
import { VERSION } from '../shared/version'
import type { DeviceConn, DeviceConnInfo, HubCore } from './core'
import type { AgentRow, Party } from './db'
import { givenUpMail, giveUpPeerMail } from './db-give-up'
import { getLink, type LinkRow, linkOfAgent, listLinks, setLinkPeerTalk, touchLink } from './db-links'
import { LinkSession, STATUS_EVERY_MS } from './link-session'
import { findLinkByToken, issueLink, linkInfo, linkMachineId, linkMachineKey, removeLink } from './link-store'

/** `lastUsedAt` is written at most this often. */
const TOUCH_EVERY_MS = 60_000
const CLIENT_MAX = 100
/** Browsers are told about this many messages a removed link had not read. */
const GIVEN_UP_SHOWN = 500

export const OPERATOR_ONLY = 'this agent only talks with the operator'

/**
 * The hub's own machine, which all links live on. To the rest of the hub it is a connected machine like any
 * other: messages are handed to it, and here that means looking for calls that wait for them.
 */
class LinkMachine implements DeviceConn {
  readonly remoteAddress = 'hub'
  readonly info: DeviceConnInfo = { version: VERSION, hostname: 'hub', platform: LINK_PLATFORM }
  readonly bufferedAmount = 0
  /** It lives in this process, so it never goes quiet. */
  readonly lastFrameAt = Number.POSITIVE_INFINITY

  constructor(
    readonly deviceId: string,
    readonly key: KeyObject,
    private readonly onFrame: (frame: HubToDeviceFrame) => void,
  ) {}

  send(frame: HubToDeviceFrame): void {
    this.onFrame(frame)
  }

  close(): void {}
}

interface KnownLink {
  link: LinkRow
  agent: AgentRow
}

/** Apps connected to /mcp with a token ("links"): who they are, who they may talk with, and their state. */
export class Links {
  /** Set by the MCP endpoint: a link got more or fewer tools. */
  onToolsChanged: (() => void) | undefined
  private machine: LinkMachine | undefined
  /** The links as of the last sync, by id: what is still known of one that was removed. */
  private known: ReadonlyMap<string, KnownLink> = new Map()
  /** By agent id. */
  private readonly sessions = new Map<string, LinkSession>()

  constructor(private readonly core: HubCore) {}

  private get db() {
    return this.core.db
  }

  list(): LinkInfo[] {
    return listLinks(this.db).map(linkInfo)
  }

  // ---------- keeping up with the database ----------

  /**
   * Brings the office in line with the links in the database, which the command line changes too: once at
   * start, after every change here, and on the 5 s ticker.
   */
  sync(): void {
    this.startMachine()
    const links = new Map<string, KnownLink>()
    for (const link of listLinks(this.db)) {
      const agent = this.db.getAgent(link.agentId)
      if (agent) links.set(link.id, { link, agent })
    }
    const gone = [...this.known].filter(([id]) => !links.has(id)).map(([, l]) => l)
    const added = [...links].filter(([id]) => !this.known.has(id)).map(([, l]) => l)
    this.known = links
    for (const l of gone) this.dismiss(l)
    for (const { agent } of added) this.core.broadcastAgent(agent)
    if (gone.length > 0 || added.length > 0) this.broadcast()
  }

  private startMachine(): void {
    if (this.machine) return
    const deviceId = linkMachineId(this.db)
    const pem = linkMachineKey(this.db)
    if (deviceId === undefined || pem === undefined) return
    this.machine = new LinkMachine(deviceId, loadPrivateKey(pem), (frame) => this.received(frame))
    this.core.devices.set(deviceId, this.machine)
    this.db.touchDevice(deviceId, this.core.now(), this.machine.info)
    this.core.delivery.redeliver(deviceId)
    this.core.broadcastMachine(deviceId)
  }

  /**
   * The link was removed: its open calls end, and its agent is gone from the office. There is no frame that
   * tells machines about a removed agent, so they learn that it is offline.
   */
  private dismiss({ link, agent }: KnownLink): void {
    const now = this.core.now()
    this.sessions.get(link.agentId)?.abortCalls()
    this.sessions.delete(link.agentId)
    const status = { state: 'offline' as const, since: now }
    const { handle } = this.core.broadcastAgent({ ...agent, online: false, status, lastSeenAt: now })
    this.core.directory.agentForgotten(link.agentId, handle, now)
    this.core.delivery.publish(givenUpMail(this.db, link.agentId, GIVEN_UP_SHOWN))
  }

  broadcast(): void {
    this.core.toUis({ t: 'links', links: this.list() })
  }

  /** 5 s ticker: changes made on the command line, and apps that stopped calling. */
  tick(): void {
    this.sync()
    for (const session of this.sessions.values()) session.refresh()
  }

  endAllCalls(): void {
    for (const session of this.sessions.values()) session.abortCalls()
  }

  // ---------- messages to linked apps ----------

  private received(frame: HubToDeviceFrame): void {
    if (frame.t === 'msg.deliver') this.wakeSoon(frame.recipients ?? [])
    // The office was paused or resumed.
    else if (frame.t === 'policy') this.wakeSoon([...this.sessions.keys()])
  }

  /** The hub still has to write down that the message was handed over, so waiting calls look after that. */
  private wakeSoon(agentIds: readonly string[]): void {
    queueMicrotask(() => {
      if (this.core.closed) return
      for (const id of agentIds) this.sessions.get(id)?.wake()
    })
  }

  /** Signs for a linked app, with the key of the machine it lives on. */
  sign(payload: object): string {
    if (!this.machine) throw new Error('there is no machine for MCP connections')
    return signObject(this.machine.key, payload)
  }

  // ---------- operator actions ----------

  create(opts: { name: string; peerTalk: boolean }): { link: LinkInfo; token: string } {
    const issued = issueLink(this.db, opts, 'operator', this.core.now(), this.core.auth.auditContext())
    this.sync()
    return { link: linkInfo(issued.link), token: issued.token }
  }

  revoke(linkId: string): void {
    const link = this.require(linkId)
    this.sessions.get(link.agentId)?.settleAnswered()
    removeLink(this.db, link, 'operator', this.core.now(), this.core.auth.auditContext())
    this.sync()
  }

  setPeerTalk(linkId: string, on: boolean): LinkInfo {
    const link = this.require(linkId)
    if (link.peerTalk !== on) {
      setLinkPeerTalk(this.db, linkId, on)
      this.core.audit('operator', 'link.peer_talk', linkId, { name: link.name, peerTalk: on })
      if (!on) this.withdraw(link)
      this.onToolsChanged?.()
      this.broadcast()
    }
    return linkInfo(this.require(linkId))
  }

  /** It may not hear from other agents any more: it leaves their meetings and never sees what they wrote. */
  private withdraw(link: LinkRow): void {
    const now = this.core.now()
    const session = this.sessions.get(link.agentId)
    session?.abortToolCalls()
    // What it was given before counts as read, not as given up.
    session?.settleAnswered()
    const agent = this.core.directory.liveAgent(link.agentId)
    for (const room of this.db.listOpenMeetings()) {
      if (this.db.isActiveMember(room.id, 'agent', agent.id)) {
        this.core.meetings.leave(agent.deviceId, room.id, agent.id, now)
      }
    }
    this.core.delivery.publish(giveUpPeerMail(this.db, link.agentId, now))
  }

  private require(linkId: string): LinkRow {
    const link = getLink(this.db, linkId)
    if (!link) throw new OfficematesError('not_found', 'This connection does not exist any more.')
    return link
  }

  // ---------- rules for the rest of the hub ----------

  isLinkMachine(deviceId: string): boolean {
    return this.machine?.deviceId === deviceId
  }

  /** Who the names and budgets of this agent belong to. */
  partyOf(agent: AgentRow): Party {
    return this.isLinkMachine(agent.deviceId) ? { agentId: agent.id } : { deviceId: agent.deviceId }
  }

  get machineId(): string | undefined {
    return this.machine?.deviceId
  }

  /** A linked app that must not exchange anything with other agents. */
  isOperatorOnly(agent: AgentRow): boolean {
    return this.isLinkMachine(agent.deviceId) && linkOfAgent(this.db, agent.id)?.peerTalk !== true
  }

  // ---------- calls ----------

  authenticate(token: string): LinkRow | undefined {
    const link = findLinkByToken(this.db, token)
    // Created on the command line a moment ago: the office learns of it now.
    if (link && !this.known.has(link.id)) this.sync()
    return link
  }

  session(link: LinkRow): LinkSession {
    let session = this.sessions.get(link.agentId)
    if (!session) {
      session = new LinkSession(this.core, link.agentId)
      this.sessions.set(link.agentId, session)
    }
    return session
  }

  /** Notes that the link was used, and by which app when it said so. Every browser and machine hears of it. */
  used(link: LinkRow, app: ClientInfo | undefined): void {
    const now = this.core.now()
    const client = app ? cleanLine(`${app.name} ${app.version ?? ''}`.trim(), CLIENT_MAX) : link.client
    const every = client === link.client ? TOUCH_EVERY_MS : STATUS_EVERY_MS
    if (link.lastUsedAt !== null && now - link.lastUsedAt < every) return
    touchLink(this.db, link.id, now, client)
    this.broadcast()
    const agent = this.db.getAgent(link.agentId)
    const vendor = detectVendor(app, {})
    if (!app || !agent || agent.vendor === vendor) return
    this.db.upsertAgent({ ...agent, vendor })
    this.core.broadcastAgent({ ...agent, vendor })
  }
}
