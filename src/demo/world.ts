import type { Rng } from './rng'

export type ApiFeature = 'money' | 'fulfillment' | 'pagination'

/**
 * Facts that carry over from one scenario to the next: PR and CI run numbers only go up, migrations get the
 * next free number, the orders contract accumulates features. Keeps a looping story from repeating itself.
 */
export class World {
  private pr: number
  private run: number
  private migrationNo: number
  private readonly versions = new Map<string, number>()
  readonly apiFeatures = new Set<ApiFeature>()

  constructor(private readonly rng: Rng) {
    this.pr = rng.int(470, 520)
    this.run = rng.int(9100, 9400)
    this.migrationNo = 41
  }

  nextPr(): number {
    this.pr += this.rng.int(1, 4)
    return this.pr
  }

  nextCiRun(): number {
    this.run += this.rng.int(3, 17)
    return this.run
  }

  /** `0042_orders_currency` style migration name. */
  nextMigration(slug: string): string {
    this.migrationNo += 1
    return `${String(this.migrationNo).padStart(4, '0')}_${slug}`
  }

  /** A short commit hash. */
  sha(): string {
    return this.rng.hex(7)
  }

  /** Version the hub will give the next upload of `name` (the demo is the only writer). */
  nextVersion(name: string): number {
    return (this.versions.get(name) ?? 0) + 1
  }

  recordVersion(name: string, version: number): void {
    this.versions.set(name, Math.max(version, this.versions.get(name) ?? 0))
  }
}
