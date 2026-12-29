import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { build, normalizePath } from 'vite'

const parser = normalizePath(fileURLToPath(new URL('../../src/workflow/qihu360-pdf-parser.ts', import.meta.url)))
const configFile = fileURLToPath(new URL('../../vite.config.ts', import.meta.url))
const entry = 'virtual:pdf-compat-test'
const expectedText = 'PDF compatibility test'

function samplePdf() {
  const stream = `BT /F1 12 Tf 15 45 Td (${expectedText}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = pdf.length
  return pdf + `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset =>
    `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

const bundle = await build({
  configFile,
  mode: 'chrome108',
  publicDir: false,
  logLevel: 'error',
  plugins: [{
    name: 'pdf-compat-test',
    resolveId: id => id === entry ? '\0' + id : undefined,
    load: id => id === '\0' + entry ? `
      import { extractPdfTextFromBytes } from ${JSON.stringify(parser)}
      window.parseTestPdf = () => extractPdfTextFromBytes(new TextEncoder().encode(${JSON.stringify(samplePdf())}))
    ` : undefined,
  }],
  build: { write: false, rollupOptions: { input: entry } },
})
const files = new Map((Array.isArray(bundle) ? bundle.flatMap(item => item.output) : bundle.output)
  .map(item => ['/' + item.fileName, item]))
const main = [...files.values()].find(item => item.type === 'chunk' && item.isEntry)
assert.ok(main)

const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname
  if (path === '/') {
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(`<script type="module" src="/${main.fileName}"></script>`)
    return
  }
  const file = files.get(path)
  if (!file) {
    response.writeHead(404).end()
    return
  }
  response.setHeader('Content-Type', 'text/javascript')
  response.end(file.type === 'chunk' ? file.code : file.source)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')

try {
  const executablePath = process.env.PATMAIL_TEST_BROWSER_EXECUTABLE || process.env.PATMAIL_TEST_360_EXECUTABLE
  const browser = await chromium.launch(executablePath ? { executablePath } : {})
  try {
    for (const useWorker of [true, false]) {
      const page = await browser.newPage()
      try {
        await page.addInitScript(useWorker => {
          const drop = (target, prop) => {
            if (!target) return
            try {
              delete target[prop]
            } catch {
              // ignore non-configurable
            }
          }
          drop(Promise, 'withResolvers')
          drop(Array.prototype, 'toSpliced')
          drop(typeof AbortSignal === 'undefined' ? undefined : AbortSignal, 'any')
          const NativeWorker = window.Worker
          window.pdfWorkerMessages = 0
          window.Worker = class extends NativeWorker {
            constructor(...args) {
              if (!useWorker) throw new Error('Test fallback when Worker cannot start')
              super(...args)
              this.addEventListener('message', () => { window.pdfWorkerMessages += 1 })
            }
          }
        }, useWorker)
        await page.goto(`http://127.0.0.1:${server.address().port}`)
        await page.waitForFunction(() => typeof window.parseTestPdf === 'function')
        const result = await page.evaluate(async () => ({
          text: await window.parseTestPdf(),
          workerMessages: window.pdfWorkerMessages,
          hasWithResolvers: typeof Promise.withResolvers === 'function',
          hasToSpliced: typeof Array.prototype.toSpliced === 'function',
          hasAbortSignalAny: typeof AbortSignal.any === 'function',
        }))
        assert.equal(result.text, expectedText)
        assert.equal(result.workerMessages > 0, useWorker)
        assert.equal(result.hasWithResolvers, true, 'Promise.withResolvers polyfill did not activate')
        assert.equal(result.hasToSpliced, true, 'Array.prototype.toSpliced polyfill did not activate')
        assert.equal(result.hasAbortSignalAny, true, 'AbortSignal.any polyfill did not activate')
      } finally {
        await page.close()
      }
    }
    console.log(`PDF compatibility passed with ${browser.version()} in worker and fallback modes.`)
  } finally {
    await browser.close()
  }
} finally {
  server.close()
}
