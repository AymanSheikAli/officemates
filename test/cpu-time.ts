/**
 * The processor time in ms that `run` takes. A clock would also count the time other programs get meanwhile,
 * so on a busy computer it would find fast code slow.
 */
export function cpuMs(run: () => unknown): number {
  const before = process.cpuUsage()
  run()
  const { user, system } = process.cpuUsage(before)
  return (user + system) / 1000
}
