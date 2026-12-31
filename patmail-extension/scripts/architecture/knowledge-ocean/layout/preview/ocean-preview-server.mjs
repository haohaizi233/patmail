// Strict loopback-only offline HTTP preview server for Knowledge Ocean Phase 14.2.
// Serves generation-pinned bundles via /data/bundle.json and immutable /data/gens/<contentId>/* routes.

import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLayoutBundle } from '../ocean-layout-io.mjs'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const GEN_ROUTE_RE = /^\/data\/gens\/(v2-[a-f0-9]{24})\/(layout-manifest\.json|projection\.json|layout\.json)$/

function resolveModuleDirs() {
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const layoutDir = resolve(scriptDir, '..')
  const koDir = resolve(layoutDir, '..')
  const sharedDir = resolve(koDir, '..', '..', '..', 'src', 'knowledge-ocean')
  return {
    routes: new Map([
      ['/app/ocean-preview-app.mjs', resolve(scriptDir, 'ocean-preview-app.mjs')],
      ['/app/ocean-preview-controller.mjs', resolve(scriptDir, 'ocean-preview-controller.mjs')],
      ['/app/ocean-layout-core.mjs', resolve(layoutDir, 'ocean-layout-core.mjs')],
      ['/app/ocean-projection.mjs', resolve(layoutDir, 'ocean-projection.mjs')],
      ['/app/ocean-selectors.mjs', resolve(koDir, 'ocean-selectors.mjs')],
      ['/app/ocean-rules.mjs', resolve(koDir, 'ocean-rules.mjs')],
      ['/app/ocean-canonical.mjs', resolve(sharedDir, 'ocean-canonical.mjs')],
      ['/app/ocean-camera-math.mjs', resolve(sharedDir, 'ocean-camera-math.mjs')],
      ['/app/ocean-domain-view.mjs', resolve(sharedDir, 'ocean-domain-view.mjs')],
      ['/app/ocean-bundle-validator.mjs', resolve(sharedDir, 'ocean-bundle-validator.mjs')],
      ['/app/ocean-interaction-controller.mjs', resolve(sharedDir, 'ocean-interaction-controller.mjs')],
    ]),
  }
}

function rewriteRelativeImports(source, routePath) {
  let out = source
  if (routePath === '/app/ocean-preview-app.mjs') {
    out = out
      .replaceAll("'../ocean-layout-core.mjs'", "'./ocean-layout-core.mjs'")
      .replaceAll("'./ocean-preview-controller.mjs'", "'./ocean-preview-controller.mjs'")
  } else if (routePath === '/app/ocean-preview-controller.mjs') {
    out = out.replaceAll("'../../../../../src/knowledge-ocean/ocean-interaction-controller.mjs'", "'./ocean-interaction-controller.mjs'")
  } else if (routePath === '/app/ocean-layout-core.mjs' || routePath === '/app/ocean-projection.mjs') {
    out = out
      .replaceAll("'../ocean-rules.mjs'", "'./ocean-rules.mjs'")
      .replaceAll("'../ocean-selectors.mjs'", "'./ocean-selectors.mjs'")
      .replaceAll("'../../../../src/knowledge-ocean/ocean-bundle-validator.mjs'", "'./ocean-bundle-validator.mjs'")
      .replaceAll("'../../../../src/knowledge-ocean/ocean-camera-math.mjs'", "'./ocean-camera-math.mjs'")
      .replaceAll("'../../../../src/knowledge-ocean/ocean-domain-view.mjs'", "'./ocean-domain-view.mjs'")
  }
  return out
}

const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PatMail 知识海洋 · Phase 14.2 离线开发预览</title>
  <style>html,body,#app{margin:0;padding:0;width:100%;height:100%;background:#0d1424;overflow:hidden;}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">
    import { mountOceanPreview } from '/app/ocean-preview-app.mjs'
    const bundle = await fetch('/data/bundle.json').then(r => {
      if (!r.ok) throw new Error('Failed to load generation-pinned bundle')
      return r.json()
    })
    const handle = mountOceanPreview(document.getElementById('app'), bundle)
    window.__patmailOceanPreview = handle
  </script>
</body>
</html>
`

function securityHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none';",
  }
}

export async function startPreviewServer({ layoutDir, host = '127.0.0.1', port = 0 } = {}) {
  if (!LOOPBACK_HOSTS.has(String(host))) {
    throw new Error(`Refusing to bind preview server to non-loopback host: ${String(host)}`)
  }
  const absLayoutDir = resolve(String(layoutDir ?? ''))
  const { routes: staticModuleRoutes } = resolveModuleDirs()

  const server = createServer((req, res) => {
    const rawUrl = String(req.url ?? '/')
    const pathname = rawUrl.split('?')[0].split('#')[0]
    let decodedPathname = pathname
    try {
      decodedPathname = decodeURIComponent(pathname)
    } catch {
      res.writeHead(400, securityHeaders('application/json; charset=utf-8'))
      res.end(JSON.stringify({ ok: false, error: 'INVALID_URL_ENCODING' }))
      return
    }
    if (decodedPathname.includes('..') || decodedPathname.includes('\\')) {
      res.writeHead(400, securityHeaders('application/json; charset=utf-8'))
      res.end(JSON.stringify({ ok: false, error: 'PATH_TRAVERSAL_REJECTED' }))
      return
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, securityHeaders('text/html; charset=utf-8'))
      res.end(PREVIEW_HTML)
      return
    }
    const modFile = staticModuleRoutes.get(pathname)
    if (modFile && existsSync(modFile)) {
      const code = rewriteRelativeImports(readFileSync(modFile, 'utf8'), pathname)
      res.writeHead(200, securityHeaders('application/javascript; charset=utf-8'))
      res.end(code)
      return
    }
    if (pathname === '/data/bundle.json') {
      try {
        const pinned = readLayoutBundle(absLayoutDir)
        res.writeHead(200, securityHeaders('application/json; charset=utf-8'))
        res.end(
          JSON.stringify({
            pointer: pinned.pointer,
            manifest: pinned.manifest,
            projection: pinned.projection,
            layout: pinned.layout,
          }),
        )
      } catch (err) {
        res.writeHead(404, securityHeaders('application/json; charset=utf-8'))
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'BUNDLE_UNAVAILABLE' }))
      }
      return
    }
    if (pathname === '/data/current.json') {
      const ptrPath = resolve(absLayoutDir, 'current.json')
      if (existsSync(ptrPath)) {
        res.writeHead(200, securityHeaders('application/json; charset=utf-8'))
        res.end(readFileSync(ptrPath, 'utf8'))
        return
      }
    }
    const genMatch = pathname.match(GEN_ROUTE_RE)
    if (genMatch) {
      const [, contentId, fileName] = genMatch
      const gensRoot = resolve(absLayoutDir, 'gens')
      const target = resolve(gensRoot, contentId, fileName)
      const rel = relative(gensRoot, target)
      if (!rel.startsWith('..') && !isAbsolute(rel) && existsSync(target)) {
        res.writeHead(200, securityHeaders('application/json; charset=utf-8'))
        res.end(readFileSync(target, 'utf8'))
        return
      }
    }
    if (
      pathname === '/data/layout-manifest.json' ||
      pathname === '/data/projection.json' ||
      pathname === '/data/layout.json'
    ) {
      try {
        const pinned = readLayoutBundle(absLayoutDir)
        const payload =
          pathname === '/data/layout-manifest.json'
            ? pinned.manifest
            : pathname === '/data/projection.json'
              ? pinned.projection
              : pinned.layout
        res.writeHead(200, securityHeaders('application/json; charset=utf-8'))
        res.end(JSON.stringify(payload))
        return
      } catch {
        // fall through to 404
      }
    }
    res.writeHead(404, securityHeaders('application/json; charset=utf-8'))
    res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const displayHost = host === '::1' ? '[::1]' : host
  return {
    url: `http://${displayHost}:${actualPort}/`,
    host,
    port: actualPort,
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        server.close(err => (err ? rejectClose(err) : resolveClose()))
      }),
  }
}
