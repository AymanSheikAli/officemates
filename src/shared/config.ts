import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { DeviceIdSchema, LevelSchema, type LocalPolicy, NameSchema, PublicKeySchema } from './protocol'

/**
 * Safety settings this machine enforces on itself, whatever the hub says. A config file written before a
 * setting existed gets the safe value. Loosening one is a local, explicit `officemates allow` or `config set`.
 */
export const DEFAULT_LOCAL_POLICY: Readonly<LocalPolicy> = Object.freeze({
  maxLevel: 'observe',
  operatorTrust: 'peer',
  remoteApprovals: 'off',
})

/** `officemates allow`: the two combinations of these settings that people choose between. */
export type AllowMode = 'read' | 'work'
export const ALLOW_POLICIES: Readonly<Record<AllowMode, Readonly<LocalPolicy>>> = Object.freeze({
  /** Agents read and answer. Whatever else a message leads to is decided on this machine first. */
  read: DEFAULT_LOCAL_POLICY,
  /** What the operator writes counts as typed by the user. Colleagues' messages stay gated. */
  work: Object.freeze({ maxLevel: 'collaborate', operatorTrust: 'user', remoteApprovals: 'on' }),
})

export function samePolicy(a: LocalPolicy, b: LocalPolicy): boolean {
  return (
    a.maxLevel === b.maxLevel &&
    a.operatorTrust === b.operatorTrust &&
    a.remoteApprovals === b.remoteApprovals
  )
}

/** Which mode a policy is, or 'custom' for any other combination. */
export function allowModeOf(policy: LocalPolicy): AllowMode | 'custom' {
  if (samePolicy(policy, ALLOW_POLICIES.read)) return 'read'
  if (samePolicy(policy, ALLOW_POLICIES.work)) return 'work'
  return 'custom'
}

const LocalPolicyConfigSchema = z
  .object({
    /** The hub can tighten levels but never raise an agent above this. */
    maxLevel: LevelSchema.default(DEFAULT_LOCAL_POLICY.maxLevel),
    /** 'peer': operator messages are handled like a colleague's (their turns are gated). */
    operatorTrust: z.enum(['user', 'peer']).default(DEFAULT_LOCAL_POLICY.operatorTrust),
    /** 'off': risky actions of residents are allowed or denied only on this machine (`officemates approvals`). */
    remoteApprovals: z.enum(['on', 'off']).default(DEFAULT_LOCAL_POLICY.remoteApprovals),
  })
  .strict()

/** ~/.officemates/config.json, written by `officemates join`, read by the daemon. */
export const MachineConfigSchema = z
  .object({
    version: z.literal(1),
    hubUrl: z.string().url(),
    hubId: z.string().max(40),
    hubName: z.string().max(100).optional(),
    hubPublicKey: PublicKeySchema,
    deviceId: DeviceIdSchema,
    name: NameSchema,
    pairedAt: z.number().int().nonnegative(),
    /** Machine-local safety settings (see DEFAULT_LOCAL_POLICY). */
    policy: LocalPolicyConfigSchema.default(() => ({ ...DEFAULT_LOCAL_POLICY })),
    /** How much tool activity detail leaves this machine for the office view. */
    shareActivity: z.enum(['full', 'kind-only', 'off']).default('full'),
    /** 'all': every session on this machine joins. 'marked': only projects with a .officemates.json. */
    autoJoin: z.enum(['all', 'marked']).default('all'),
    /** Allow plain http:// to a non-private host (set by `join --insecure`). */
    insecure: z.boolean().default(false),
  })
  .strict()
export type MachineConfig = z.infer<typeof MachineConfigSchema>

/** The stricter of two operator trust settings: 'peer' (gated) wins. */
export function stricterOperatorTrust(
  a: LocalPolicy['operatorTrust'],
  b: LocalPolicy['operatorTrust'],
): LocalPolicy['operatorTrust'] {
  return a === 'user' && b === 'user' ? 'user' : 'peer'
}

/** Per-project file: .officemates.json (searched from cwd up to the git root or home). */
export const ProjectConfigSchema = z
  .object({
    name: z.string().max(100).optional(),
    role: z.string().max(200).optional(),
    level: LevelSchema.optional(),
  })
  .strict()
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>

/** Writes JSON atomically (temp file + rename) with owner-only permissions. */
export function writeJsonAtomic(path: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  renameSync(tmp, path)
  chmodSync(path, mode)
}

export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function loadMachineConfig(path: string): MachineConfig {
  return MachineConfigSchema.parse(readJsonFile(path))
}

export function saveMachineConfig(path: string, config: MachineConfig): void {
  writeJsonAtomic(path, MachineConfigSchema.parse(config))
}
