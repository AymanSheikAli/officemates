import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { DeviceIdSchema, LevelSchema, NameSchema, PublicKeySchema } from './protocol'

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
    /** Local policy floor: the hub can tighten levels but never raise an agent above this. */
    policy: z
      .object({ maxLevel: LevelSchema.default('collaborate') })
      .strict()
      .default({ maxLevel: 'collaborate' }),
    /** How much tool activity detail leaves this machine for the office view. */
    shareActivity: z.enum(['full', 'kind-only', 'off']).default('full'),
    /** 'all': every session on this machine joins. 'marked': only projects with a .officemates.json. */
    autoJoin: z.enum(['all', 'marked']).default('all'),
    /** Allow plain http:// to a non-private host (set by `join --insecure`). */
    insecure: z.boolean().default(false),
  })
  .strict()
export type MachineConfig = z.infer<typeof MachineConfigSchema>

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
