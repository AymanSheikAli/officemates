import { existsSync, readFileSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
}

const PLACEHOLDER = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Officemates hub</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem; color: #1f2328; }
code { background: #f0f1f3; padding: 0.1em 0.35em; border-radius: 4px; }
</style>
</head>
<body>
<h1>The Officemates hub is running</h1>
<p>The web UI is not built, so there is nothing to show here yet.
Build it with <code>npm run build</code> and restart the hub.</p>
<p>Machines can still pair and agents can still talk to each other.</p>
</body>
</html>
`

function isOfficematesPackage(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }
    return pkg.name === 'officemates'
  } catch {
    return false
  }
}

/**
 * The built UI: `dist/web` next to the bundled CLI (dist/cli.mjs), or `<package root>/dist/web` when running
 * from source. Falls back to the first candidate (which then serves the placeholder page).
 */
export function defaultWebDir(moduleUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(moduleUrl))
  const candidates: string[] = []
  if (basename(here) === 'dist') candidates.push(join(here, 'web'))
  let dir = here
  for (let i = 0; i < 6; i++) {
    if (isOfficematesPackage(dir)) candidates.push(join(dir, 'dist', 'web'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const c of candidates) if (existsSync(join(c, 'index.html'))) return c
  return candidates[0] ?? join(here, 'web')
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
}

/** Hashed build output can be cached forever; everything else is revalidated. */
function cacheControl(relPath: string): string {
  return relPath.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
}

export class StaticFiles {
  readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  /** GET/HEAD for anything outside /api and /ws. */
  async serve(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const head = req.method === 'HEAD'
    const index = join(this.root, 'index.html')
    if (!existsSync(index)) {
      if (extname(pathname)) return this.notFound(res, head)
      return this.send(res, head, 200, Buffer.from(PLACEHOLDER), 'text/html; charset=utf-8', 'no-cache')
    }
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      return this.notFound(res, head)
    }
    const segments = decoded.split('/').filter((s) => s.length > 0)
    // Dot segments cover "..", "." and dotfiles; NUL and backslashes never name a UI file.
    if (segments.some((s) => s.startsWith('.') || s.includes('\0') || s.includes('\\'))) {
      return this.notFound(res, head)
    }
    const rel = segments.join('/')
    if (rel) {
      const file = resolve(this.root, rel)
      if (!isInside(this.root, file)) return this.notFound(res, head)
      const info = await stat(file).catch(() => undefined)
      if (info?.isFile()) {
        // Symlinks must not lead out of the UI directory.
        const [realRoot, realFile] = await Promise.all([realpath(this.root), realpath(file)])
        if (!isInside(realRoot, realFile)) return this.notFound(res, head)
        const ext = extname(file).toLowerCase()
        const body = await readFile(realFile)
        return this.send(
          res,
          head,
          200,
          body,
          CONTENT_TYPES[ext] ?? 'application/octet-stream',
          cacheControl(rel),
        )
      }
      // Missing files with an extension are real 404s; anything else is a client-side route.
      if (extname(rel)) return this.notFound(res, head)
    }
    const body = await readFile(index)
    return this.send(res, head, 200, body, CONTENT_TYPES['.html'] as string, 'no-cache')
  }

  private notFound(res: ServerResponse, head: boolean): void {
    this.send(res, head, 404, Buffer.from('Not found\n'), 'text/plain; charset=utf-8', 'no-cache')
  }

  private send(
    res: ServerResponse,
    head: boolean,
    status: number,
    body: Buffer,
    type: string,
    cache: string,
  ): void {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': cache })
    res.end(head ? undefined : body)
  }
}
