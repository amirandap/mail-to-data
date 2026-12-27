'use strict'
/**
 * parsers/utils/qr-scan.js
 * Decodes any QR code found on an invoice, whichever raster it arrives as.
 * Pure-JS decode (jsQR + pngjs + jpeg-js) — no native binary deps (libzbar
 * segfaults on some platforms; jsQR avoids that entirely at the cost of
 * being a bit slower, which doesn't matter for one QR per invoice).
 *
 * PDFs are rasterized first (pdftoppm) since jsQR needs pixels, not vector
 * paths. Photos/screenshots forwarded from Slack/WhatsApp (image/jpeg,
 * image/png) already are pixels, so they're decoded directly — no render
 * step needed.
 */

const fs         = require('fs')
const zlib = require('node:zlib')
const os         = require('os')
const path       = require('path')
const { execFile } = require('child_process')
const { promisify } = require('util')
const { PNG }    = require('pngjs')
const jpeg       = require('jpeg-js')
const jsQR       = require('jsqr')

const execFileAsync = promisify(execFile)

// ── Render acotado (2026-10-11) ─────────────────────────────────────────────
// Antes: `execFileSync('pdftoppm', ['-r', '300', …])` con 60 s de tope. Dos
// problemas, los dos vistos en producción el 2026-10-10 con una foto larga de
// iPhone guardada como PDF (página de 1325 × 3864 pt = 18 × 54 pulgadas):
//
//  1. 300 dpi fijos SIN mirar el tamaño de la página: 5523 × 16104 px (89 Mpx)
//     para una imagen que tiene 1324 × 3863. Rasterizar por encima de la
//     resolución real no agrega información al QR — sólo tiempo: >60 s y SIGKILL,
//     en cada uno de los 10 reintentos del cliente.
//  2. `execFileSync` bloquea el event loop: mientras rasterizaba, el servicio
//     entero (QR de otras facturas, estados de cuenta, /pdf-decrypt, /health)
//     quedaba congelado.
//
// Ahora el dpi se calcula para que el lado largo no pase de MAX_LONG_SIDE_PX
// (una hoja carta sigue a 300 dpi; la foto larga baja a ~75), el render es
// asíncrono, como mucho MAX_CONCURRENT_RENDERS a la vez, y el tope queda por
// debajo de los 30 s que espera el hub — antes el hub abandonaba y poppler
// seguía quemando CPU hasta los 60.
const MAX_DPI                = 300
const MIN_DPI                = 50
const MAX_LONG_SIDE_PX       = 4000
const PDFTOPPM_TIMEOUT_MS    = 25_000
const PDFINFO_TIMEOUT_MS     = 5_000
const MAX_CONCURRENT_RENDERS = 2
const MAX_BUFFER             = 20 * 1024 * 1024

/**
 * dpi de render para una página de `widthPt` × `heightPt` puntos (1/72"): el
 * más alto que no pase de MAX_DPI ni deje el lado largo por encima de
 * MAX_LONG_SIDE_PX. Puro, para poder testearlo sin poppler.
 * @param {number} widthPt
 * @param {number} heightPt
 * @returns {number}
 */
function renderDpiFor(widthPt, heightPt) {
  const longSideIn = Math.max(widthPt, heightPt) / 72
  if (!Number.isFinite(longSideIn) || longSideIn <= 0) return MAX_DPI
  return Math.max(MIN_DPI, Math.min(MAX_DPI, Math.floor(MAX_LONG_SIDE_PX / longSideIn)))
}

/**
 * Tamaño de la página en puntos, según `pdfinfo` (instantáneo, no rasteriza).
 * null si no se pudo leer — el caller cae a MAX_DPI, como antes.
 * @param {string} pdfPath
 * @param {number} page
 * @returns {Promise<{widthPt: number, heightPt: number} | null>}
 */
async function pageSizePt(pdfPath, page) {
  try {
    const { stdout } = await execFileAsync('pdfinfo', ['-f', String(page), '-l', String(page), pdfPath], { timeout: PDFINFO_TIMEOUT_MS })
    const m = String(stdout).match(/Page\s+(?:\d+\s+)?size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/i)
    return m ? { widthPt: Number(m[1]), heightPt: Number(m[2]) } : null
  } catch {
    return null
  }
}

// Semáforo mínimo: un PDF pesado no puede acaparar los núcleos del servidor.
let activeRenders = 0
const waitingRenders = []
async function withRenderSlot(fn) {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) await new Promise((resolve) => waitingRenders.push(resolve))
  activeRenders++
  try {
    return await fn()
  } finally {
    activeRenders--
    const next = waitingRenders.shift()
    if (next) next()
  }
}

/**
 * @param {{data: Buffer, width: number, height: number}} rgba
 * @returns {string|null}
 */
function decodeQr(rgba) {
  const result = jsQR(new Uint8ClampedArray(rgba.data), rgba.width, rgba.height)
  return result ? result.data : null
}

/**
 * @param {Buffer} pdfBuffer
 * @param {{page?: number, dpi?: number}} [opts] - `dpi` fuerza un valor; sin él
 *   se calcula con `renderDpiFor` según el tamaño de la página.
 * @returns {Promise<string|null>} the decoded QR payload (e.g. a URL), or null if none found
 */
async function findQrInPdf(pdfBuffer, { page = 1, dpi } = {}) {
  const tmpDir  = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-scan-'))
  const pdfPath = path.join(tmpDir, 'in.pdf')
  const outBase = path.join(tmpDir, 'page')

  try {
    fs.writeFileSync(pdfPath, pdfBuffer)
    let renderDpi = dpi
    if (!renderDpi) {
      const size = await pageSizePt(pdfPath, page)
      renderDpi = size ? renderDpiFor(size.widthPt, size.heightPt) : MAX_DPI
    }
    await withRenderSlot(() =>
      execFileAsync(
        'pdftoppm',
        ['-png', '-r', String(renderDpi), '-f', String(page), '-l', String(page), pdfPath, outBase],
        { timeout: PDFTOPPM_TIMEOUT_MS, maxBuffer: MAX_BUFFER, killSignal: 'SIGKILL' },
      ),
    )

    const pngPath = `${outBase}-${page}.png`
    if (!fs.existsSync(pngPath)) return null
    return decodeQr(readPng(fs.readFileSync(pngPath)))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

const MAX_IMAGE_PIXELS = 40_000_000
const PNG_SIGNATURE_BYTES = 8
const PNG_CHUNK_OVERHEAD = 12 // largo + tipo + CRC

function imageTooLarge() {
  return Object.assign(new Error('Image is too large to scan'), { code: 'IMAGE_TOO_LARGE' })
}

/**
 * `PNG.sync.read` reserva ancho × alto sin tope, así que las dimensiones se
 * revisan antes. Se rechaza un segundo IHDR (pisaría al primero) y, en PNG
 * entrelazados, se acota el inflate porque pngjs no lo hace.
 */
function readPng(buffer) {
  const idat = []
  let interlaced = false
  let pixels = 0
  for (let at = PNG_SIGNATURE_BYTES; at + PNG_CHUNK_OVERHEAD <= buffer.length; at += PNG_CHUNK_OVERHEAD + buffer.readUInt32BE(at)) {
    const type = buffer.toString('latin1', at + 4, at + 8)
    if (type === 'IHDR') {
      if (at !== PNG_SIGNATURE_BYTES) throw new Error('Invalid PNG: unexpected IHDR')
      pixels = buffer.readUInt32BE(at + 8) * buffer.readUInt32BE(at + 12)
      if (pixels > MAX_IMAGE_PIXELS) throw imageTooLarge()
      interlaced = buffer[at + 20] === 1
    }
    if (type === 'IDAT') idat.push(buffer.subarray(at + 8, at + 8 + buffer.readUInt32BE(at)))
  }
  // 8 bytes por píxel es RGBA de 16 bits; el doble cubre los bytes de filtro.
  if (interlaced) zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: pixels * 16 + 1024 })
  return PNG.sync.read(buffer)
}

/**
 * Decodes a QR directly from a JPEG or PNG photo/screenshot — no PDF
 * rasterization needed, the bytes are already pixels.
 * @param {Buffer} imageBuffer
 * @param {string} mimetype - e.g. 'image/jpeg', 'image/png'
 * @returns {string|null}
 */
function findQrInImage(imageBuffer, mimetype) {
  if (/png/i.test(mimetype)) {
    return decodeQr(readPng(imageBuffer))
  }
  if (/jpe?g/i.test(mimetype)) {
    return decodeQr(jpeg.decode(imageBuffer, { useTArray: true, maxResolutionInMP: MAX_IMAGE_PIXELS / 1e6 }))
  }
  throw new Error(`Unsupported image mimetype for QR scan: ${mimetype}`)
}

module.exports = { findQrInPdf, findQrInImage, renderDpiFor, MAX_LONG_SIDE_PX }
