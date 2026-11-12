// Scene clocks. Scene time is seconds; every animation and every store event is stamped with it.
// Live mode follows performance.now(); fixture mode is a simulated clock that can pause and jump.

export interface Clock {
  /** Current scene time in seconds. */
  now(): number
  /** Wall-clock ms for a scene time (relative times, zzz after two idle minutes). */
  wall(t: number): number
  /** Advances by a frame's real duration (ms). */
  tick(dtMs: number): void
  paused: boolean
}

export class LiveClock implements Clock {
  paused = false
  private frozen: number | null = null

  now(): number {
    return this.frozen ?? performance.now() / 1000
  }

  wall(t: number): number {
    return Date.now() - (performance.now() / 1000 - t) * 1000
  }

  tick(): void {
    if (this.paused && this.frozen === null) this.frozen = performance.now() / 1000
    if (!this.paused) this.frozen = null
  }
}

export class SimClock implements Clock {
  paused: boolean
  speed = 1
  private t: number

  constructor(
    start: number,
    private readonly epoch: number,
    paused = false,
  ) {
    this.t = start
    this.paused = paused
  }

  now(): number {
    return this.t
  }

  wall(t: number): number {
    return Math.round(this.epoch + t * 1000)
  }

  tick(dtMs: number): void {
    if (!this.paused) this.t += Math.min(0.1, dtMs / 1000) * this.speed
  }

  set(t: number): void {
    this.t = t
  }
}
