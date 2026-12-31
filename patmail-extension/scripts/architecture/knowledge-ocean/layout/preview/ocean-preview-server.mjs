// Strict loopback-only offline HTTP preview server for Knowledge Ocean Phase 14.1.
// Serves only allowlisted generated layout data and browser-safe ES modules.

import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function resolveModuleDirs() {
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const layoutDir = resolve(scriptDir, '..')
  const koDir = resolve(layoutDir, '..')
  return {
    routes: new Map([
      ['/app/ocean-preview-app.mjs', resolve(scriptDir, 'ocean-preview-app.mjs')],
      ['/app/ocean-preview-controller.mjs', resolve(scriptDir, 'ocean-preview-controller.mjs')],
      ['/app/ocean-layout-core.mjs', resolve(layoutDir, 'ocean-layout-core.mjs')],
      ['/app/ocean-projection.mjs', resolve(layoutDir, 'ocean-projection.mjs')],
      ['/app/ocean-selectors.mjs', resolve(koDir, 'ocean-selectors.mjs')],
      ['/app/ocean-rules.mjs', resolve(koDir, 'ocean-rules.mjs')],
    ]),
  }
}

function rewriteRelativeImports(source, routePath) {
  if (routePath === '/app/ocean-preview-app.mjs') {
    return source
      .replaceAll("'../ocean-layout-core.mjs'", "'./ocean-layout-core.mjs'")
      .replaceAll("'./ocean-preview-controller.mjs'", "'./ocean-preview-controller.mjs'")
  }
  if (routePath === '/app/ocean-preview-controller.mjs') {
    return source.replaceAll("'../ocean-projection.mjs'", "'./ocean-projection.mjs'")
  }
  if (routePath === '/app/ocean-layout-core.mjs' || routePath === '/app/ocean-projection.mjs') {
    return source
      .replaceAll("'../ocean-rules.mjs'", "'./ocean-rules.mjs'")
      .replaceAll("'../ocean-selectors.mjs'", "'./ocean-selectors.mjs'")
  }
  return source
}

const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PatMail 知识海洋 · Phase 14.1 离线开发预览</title>
  <style>html,body,#app{margin:0;padding:0;width:100%;height:100%;background:#0d1424;overflow:hidden;}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">
    import { mountOceanPreview } from '/app/ocean-preview-app.mjs'
    const [manifest, projection, layout] = await Promise.all([
      fetch('/data/layout-manifest.json').then(r => r.json()),
      fetch('/data/projection.json').then(r => r.json()),
      fetch('/data/layout.json').then(r => r.json()),
    ])
    const handle = mountOceanPreview(document.getElementById('app'), { manifest, projection, layout })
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
  const dataRoutes = new Map([
    ['/data/layout-manifest.json', resolve(absLayoutDir, 'layout-manifest.json')],
    ['/data/projection.json', resolve(absLayoutDir, 'projection.json')],
    ['/data/layout.json', resolve(absLayoutDir, 'layout.json')],
  ])

  const server = createServer((req, res) => {
    const rawUrl = String(req.url ?? '/')
    const pathname = rawUrl.split('?')[0].split('#')[0]
    if (pathname.includes('..') || pathname.includes('\\')) {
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
    const dataFile = dataRoutes.get(pathname)
    if (dataFile && existsSync(dataFile)) {
      res.writeHead(200, securityHeaders('application/json; charset=utf-8'))
      res.end(readFileSync(dataFile, 'utf8'))
      return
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
