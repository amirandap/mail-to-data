'use strict'
const { execFileSync } = require('node:child_process')

function lineText(line) { return line.cells.map(cell => cell.text.trim()).filter(Boolean).join(' ') }
function cellsBetween(line, from, to) { return line.cells.filter(cell => cell.x >= from && cell.x < to) }

// Poppler supplies word coordinates at 72 dpi. Group across text blocks by
// page/y, since the debit and credit columns can live in separate PDF blocks.
function parseTsv(tsv) {
  const lines = new Map()
  for (const row of tsv.split(/\r?\n/).slice(1)) {
    const fields = row.split('\t')
    if (fields[0] !== '5' || fields.length < 12) continue
    const page = Number(fields[1]), x = Number(fields[6]), top = Number(fields[7])
    const text = fields.slice(11).join('\t').trim()
    if (!text || !Number.isFinite(x) || !Number.isFinite(top)) continue
    const y = Math.round(top)
    const key = `${page}:${y}`
    if (!lines.has(key)) lines.set(key, { page, y, cells: [] })
    lines.get(key).cells.push({ x, text })
  }
  return [...lines.values()].sort((a, b) => a.page - b.page || a.y - b.y)
    .map(line => ({ ...line, cells: line.cells.sort((a, b) => a.x - b.x) }))
}
function extractPositionalLines(filePath) {
  return parseTsv(execFileSync('pdftotext', ['-tsv', filePath, '-'], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 20 * 1024 * 1024, killSignal: 'SIGKILL',
  }))
}
module.exports = { lineText, cellsBetween, parseTsv, extractPositionalLines }
