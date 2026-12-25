// Scene clocks. Scene time is seconds; every animation and every store event is stamped with it.

export interface Clock {
  /** Current scene time in seconds. */
  now(): number
  /** Wall-clock ms for a scene time (relative times, zzz after two idle minutes). */
  wall(t: number): number
}

const seconds = (): number => performance.now() / 1000

export class LiveClock implements Clock {
  now(): number {
    return seconds()
  }

  wall(t: number): number {
    return Date.now() - (seconds() - t) * 1000
  }
}

/** The clock of the simulated hub: it starts anywhere, can stand still and can jump. */
export class SimClock implements Clock {
  /** When it was last set or started, in real seconds; null while it stands still. */
  private since: number | null

  constructor(
    private t: number,
    private readonly epoch: number,
    paused = false,
  ) {
    this.since = paused ? null : seconds()
  }

  now(): number {
    return this.since === null ? this.t : this.t + seconds() - this.since
  }

  wall(t: number): number {
    return Math.round(this.epoch + t * 1000)
  }

  set(t: number): void {
    this.t = t
    if (this.since !== null) this.since = seconds()
  }

  get paused(): boolean {
    return this.since === null
  }

  set paused(paused: boolean) {
    this.t = this.now()
    this.since = paused ? null : seconds()
  }
}
