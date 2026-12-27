'use strict'
/**
 * test/helpers/app.js — arranque de la app para las pruebas de rutas.
 *
 * `server.js` exporta `{ app }` y sólo escucha (y sólo valida el despliegue,
 * posiblemente saliendo del proceso) bajo `require.main === module`, así que
 * aquí basta con `app.listen(0)` + el `fetch` global de Node. Cero supertest.
 *
 * `PARSING_DATA_DIR=:memory:` se fija ANTES de requerir nada del servicio:
 * `db.js` lee la variable en el nivel superior del módulo y crea el archivo en
 * ese momento. Sin esto, toda prueba de rutas escribiría en `data/parsing.db`
 * dentro del repo, sobre datos bancarios reales.
 */

// Debe ejecutarse antes de cualquier require del servicio.
process.env.PARSING_DATA_DIR = ':memory:'

/**
 * Arranca la app en un puerto efímero.
 * @returns {Promise<{baseUrl:string, port:number, close:()=>Promise<void>}>}
 */
async function startApp() {
  const { app } = require('../../server')

  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1')
    s.once('listening', () => resolve(s))
    s.once('error', reject)
  })

  const { port } = server.address()

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * `fetch` + parseo de JSON en un paso, devolviendo también el estado y el
 * content-type. Varias pruebas comprueban justamente que la respuesta ES JSON
 * (el 404 de Express devolvía HTML y rompía todo `await response.json()`).
 */
async function req(baseUrl, pathname, opts = {}) {
  const res  = await fetch(baseUrl + pathname, opts)
  const type = res.headers.get('content-type') || ''
  const raw  = await res.text()
  let body = null
  let parseError = null
  try { body = JSON.parse(raw) } catch (e) { parseError = e }
  return { status: res.status, headers: res.headers, contentType: type, body, raw, parseError }
}

/** Construye un multipart/form-data con un archivo y campos de texto. */
function formData(fileName, buffer, contentType = 'application/octet-stream', fields = {}) {
  const fd = new FormData()
  fd.append('file', new Blob([buffer], { type: contentType }), fileName)
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v))
  return fd
}

module.exports = { startApp, req, formData }
