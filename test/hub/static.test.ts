import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defaultWebDir } from '../../src/hub/static'
import { startTestHub, type TestHub, tempDir } from './helpers'

let hub: TestHub
let root: string

/** Sends the path exactly as given (fetch would normalize the dot segments away). */
function rawGet(
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const url = new URL(hub.url)
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, method }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => {
        body += c
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
}

beforeAll(async () => {
  root = tempDir('om-web-')
  const web = join(root, 'dist', 'web')
  mkdirSync(join(web, 'assets'), { recursive: true })
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Officemates</title><div id="app"></div>')
  writeFileSync(join(web, 'assets', 'index-AbC123xy.js'), 'console.log("ui")')
  writeFileSync(join(web, 'assets', 'index-AbC123xy.css'), 'body{}')
  writeFileSync(join(web, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(join(web, '.env'), 'SECRET=1')
  writeFileSync(join(root, 'outside.txt'), 'outside the web root')
  symlinkSync(join(root, 'outside.txt'), join(web, 'escape.txt'))
  hub = await startTestHub({ dataDir: join(root, 'data'), webDir: web })
})

afterAll(async () => {
  await hub.close()
  rmSync(root, { recursive: true, force: true })
})

describe('static UI', () => {
  it('serves index.html without caching', async () => {
    const res = await rawGet('/')
    expect(res.status).toBe(200)
    expect(res.body).toContain('<div id="app">')
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(res.headers['cache-control']).toBe('no-cache')
  })

  it('caches hashed assets forever with the right types', async () => {
    const js = await rawGet('/assets/index-AbC123xy.js')
    expect(js.status).toBe(200)
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    const css = await rawGet('/assets/index-AbC123xy.css')
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8')
    const svg = await rawGet('/favicon.svg')
    expect(svg.headers['content-type']).toBe('image/svg+xml')
    expect(svg.headers['cache-control']).toBe('no-cache')
  })

  it('falls back to index.html for client routes but 404s missing files', async () => {
    for (const path of ['/login', '/meetings/r_123', '/settings/']) {
      const res = await rawGet(path)
      expect(res.status).toBe(200)
      expect(res.body).toContain('<div id="app">')
    }
    expect((await rawGet('/assets/missing-123.js')).status).toBe(404)
  })

  it('never serves files outside the web root or dotfiles', async () => {
    const attempts = [
      '/../outside.txt',
      '/assets/../../outside.txt',
      '/%2e%2e/outside.txt',
      '/assets/%2e%2e%2f%2e%2e%2foutside.txt',
      '/..%5coutside.txt',
      '/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/.env',
      '/assets/%00.js',
      '/escape.txt',
      '/%E0%A4%A',
    ]
    for (const path of attempts) {
      const res = await rawGet(path)
      expect(res.body, path).not.toContain('outside the web root')
      expect(res.body, path).not.toContain('SECRET')
      expect(res.body, path).not.toContain('root:')
      expect([400, 404], path).toContain(res.status)
    }
  })

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = await rawGet('/', 'HEAD')
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(Number(head.headers['content-length'])).toBeGreaterThan(0)
    expect((await rawGet('/', 'POST')).status).toBe(405)
  })
})

describe('defaultWebDir', () => {
  it('finds dist/web next to the bundled CLI', () => {
    const dir = tempDir('om-pkg-')
    try {
      mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
      writeFileSync(join(dir, 'dist', 'web', 'index.html'), 'x')
      expect(defaultWebDir(pathToFileURL(join(dir, 'dist', 'cli.mjs')).href)).toBe(join(dir, 'dist', 'web'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('walks up to the officemates package when running from source', () => {
    const dir = tempDir('om-pkg-')
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'officemates' }))
      mkdirSync(join(dir, 'src', 'hub'), { recursive: true })
      mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
      writeFileSync(join(dir, 'dist', 'web', 'index.html'), 'x')
      expect(defaultWebDir(pathToFileURL(join(dir, 'src', 'hub', 'static.ts')).href)).toBe(
        join(dir, 'dist', 'web'),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ignores other packages and falls back to the expected location', () => {
    const dir = tempDir('om-pkg-')
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'something-else' }))
      mkdirSync(join(dir, 'dist', 'web'), { recursive: true })
      writeFileSync(join(dir, 'dist', 'web', 'index.html'), 'x')
      mkdirSync(join(dir, 'lib'), { recursive: true })
      const found = defaultWebDir(pathToFileURL(join(dir, 'lib', 'static.js')).href)
      expect(found).not.toBe(join(dir, 'dist', 'web'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
