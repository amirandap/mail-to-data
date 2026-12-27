'use strict'
/**
 * POST /pipeline — subida, dry-run y persistencia de auditoría.
 *
 * Tres regresiones con nombre:
 *   · `?dryRun=0` y `?dryRun=no` ACTIVABAN el dry-run (`if (!dryRun || dryRun === 'false')`),
 *     y `?dryRun` a secas —la forma habitual de un flag— lo DESACTIVABA.
 *   · subir un tipo no soportado reventaba con 500 en vez de 415.
 *   · un `.xlsx` insertaba 'xlsx' crudo en una columna con
 *     CHECK(file_type IN ('csv','pdf','xls')): el INSERT lanzaba, un `catch` se
 *     lo tragaba, y la respuesta salía 200 OK con `statementId: null`,
 *     indistinguible de un dry-run correcto.
 */

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')

const { startApp, req } = require('../helpers/app')
const {
  readFixtureBuffer, tmpDir, rmDir, writeXlsx, banreservasSheetLegit,
} = require('../helpers/fixtures')

const CSV = readFixtureBuffer('popular-ahorro-177.csv')

let app, dir, xlsx

before(async () => {
  app  = await startApp()
  dir  = tmpDir('eps-route-')
  xlsx = writeXlsx(dir, 'MovimientosDeCuenta.xlsx', banreservasSheetLegit())
})

after(async () => {
  rmDir(dir)
  await app.close()
})

/** Sube un archivo a /pipeline. `query` va tal cual tras la ruta. */
async function subir(buffer, fileName, contentType, query = '') {
  const fd = new FormData()
  fd.append('file', new Blob([buffer], { type: contentType }), fileName)
  return req(app.baseUrl, `/pipeline${query}`, { method: 'POST', body: fd })
}

describe('POST /pipeline — el camino feliz', () => {
  test('un CSV de Banco Popular se parsea y se persiste', async () => {
    const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.template.id, 'popular-ahorro')
    assert.equal(r.body.banco, 'popular')
    assert.equal(r.body.tx_count, 3)
    assert.equal(r.body.txCount, 3, 'alias camelCase para clientes vivos')
    assert.equal(r.body.dry_run, false)
    assert.equal(r.body.persisted, true)
    assert.ok(Number.isInteger(r.body.statement_id))
    assert.equal(r.body.statement_id, r.body.statementId)
  })

  test('las filas viajan con el signo correcto tras la fila ilegible', async () => {
    const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv')
    const fila = r.body.rows.find(x => x.fecha === '03/01/2026')
    assert.equal(fila.monto, -500)
    assert.equal(fila.metodo_signo, 'balance')
  })

  test('subir dos veces el mismo archivo deduplica en vez de duplicar la auditoría', async () => {
    const a = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv')
    const b = await subir(CSV, 'otro-nombre.csv', 'text/csv')
    assert.equal(b.body.deduped, true, 'la clave de negocio no incluye source_file')
    assert.equal(b.body.statement_id, a.body.statement_id)
  })

  test('REGRESIÓN: un .xlsx se persiste como file_type "xls" (antes el INSERT reventaba en silencio y salía 200 con statementId null)', async () => {
    const r = await subir(
      xlsx.buffer, 'MovimientosDeCuenta.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.template.id, 'banreservas-ahorro')
    assert.equal(r.body.persisted, true, 'un xlsx DEBE persistirse')
    assert.ok(Number.isInteger(r.body.statement_id), 'statementId null era el síntoma del bug')
    assert.equal(r.body.persisted_reason, undefined)
  })

  /**
   * ── BUG DE PRODUCCIÓN ENCONTRADO, NO ARREGLADO ──────────────────────────
   * El motor hace lo correcto: `pipeline.js:126-138` lanza un Error con
   * `status = 422`, `expose = true` y `code = 'XLS_NOT_BANRESERVAS'`
   * (la prueba de unidad `test/parsers/banreservas-xls.test.js` lo verifica y
   * está en verde). La RUTA lo descarta.
   *
   * `routes/pipeline.js:79-88` envuelve todo lo que lance `runPipeline` y
   * decide 4xx vs 5xx SÓLO por el TEXTO del mensaje, contra
   * CLIENT_ERROR_PATTERNS (`routes/pipeline.js:48-54`):
   *
   *     if (isClientPipelineError(err.message)) throw httpError(422, …)
   *     throw serverError(`runPipeline failed for ${fileName}: …`, err)
   *
   * El mensaje "El archivo … no tiene la estructura de un estado de
   * Banreservas …" no casa con ningún patrón (todos están en inglés), así que
   * `err.status = 422` y `err.code` se pierden y el cliente recibe:
   *
   *     HTTP 500  {"error":"Internal server error"}
   *
   * Consecuencias:
   *   · el cliente no puede distinguir "subiste el archivo equivocado" de
   *     "el servicio está roto", que es justo lo que el 422 venía a arreglar;
   *   · cada archivo mal subido genera un 5xx con stack completo en el log,
   *     o sea una alerta falsa de error del servidor;
   *   · el `err.expose = true` del motor no sirve de nada: el mensaje que
   *     explica QUÉ marcador falta nunca llega.
   *
   * Arreglo sugerido (no aplicado): antes del `serverError`, honrar el estado
   * que el error ya trae —`const s = Number(err.status || err.statusCode)`; si
   * es 4xx, repropagarlo con su `code`— y dejar el emparejamiento por mensaje
   * sólo como respaldo para los errores que no lo declaran.
   *
   * Quitar el `skip` en cuanto se aplique: la prueba describe el
   * comportamiento correcto.
   */
  test('un XLSX sin las marcas de Banreservas da 422 con código, no datos plausibles y falsos', async () => {
    const { banreservasSheetImpostor } = require('../helpers/fixtures')
    const impostor = writeXlsx(dir, 'MovimientosDeCuenta-otro.xlsx', banreservasSheetImpostor())
    const r = await subir(
      impostor.buffer, 'MovimientosDeCuenta-otro.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    assert.equal(r.status, 422, 'hoy devuelve 500 con {"error":"Internal server error"}')
    assert.equal(r.body.code, 'XLS_NOT_BANRESERVAS')
  })

  /**
   * Aquí vivía una prueba que fijaba el comportamiento roto (500 sin código)
   * para forzar a mirar la de arriba. El bug está arreglado en
   * `routes/pipeline.js`: el catch respeta `err.status`/`err.code` del motor en
   * vez de clasificar por el TEXTO del mensaje, así que ya no hace falta.
   */

  test('un CSV que no casa con ningún template da 422, no 500', async () => {
    const r = await subir(Buffer.from('col1,col2\n1,2\n'), 'cualquiera.csv', 'text/csv')
    assert.equal(r.status, 422)
    assert.equal(r.body.code, 'PIPELINE_NO_MATCH')
  })

  test('sin archivo → 400 con un único texto de error', async () => {
    const r = await req(app.baseUrl, '/pipeline', { method: 'POST', body: new FormData() })
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'FILE_REQUIRED')
  })

  test('un templateId inexistente da 422 con la pista de cómo listarlos', async () => {
    const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv', '?templateId=inventado')
    assert.equal(r.status, 422)
    assert.match(r.body.error, /Template not found/)
  })
})

describe('POST /pipeline — ?dryRun', () => {
  const casos = [
    // [query,            dry_run esperado, nota]
    ['?dryRun=0',   false, 'REGRESIÓN: "0" es FALSO (antes activaba el dry-run)'],
    ['?dryRun=no',  false, 'REGRESIÓN: "no" es FALSO (antes activaba el dry-run)'],
    ['?dryRun=false', false, ''],
    ['?dryRun=off', false, ''],
    ['?dryRun',     true,  'REGRESIÓN: el flag vacío es VERDADERO (antes lo desactivaba)'],
    ['?dryRun=',    true,  ''],
    ['?dryRun=1',   true,  ''],
    ['?dryRun=true', true, ''],
    ['?dryRun=yes', true,  ''],
    ['',            false, 'sin el parámetro, no hay dry-run'],
  ]

  for (const [query, esperado, nota] of casos) {
    test(`${query || '(sin parámetro)'} → dry_run ${esperado}${nota ? ` — ${nota}` : ''}`, async () => {
      const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv', query)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.dry_run, esperado)
      if (esperado) {
        assert.equal(r.body.persisted, false)
        assert.equal(r.body.statement_id, null)
        assert.equal(r.body.persisted_reason, 'dry run requested')
      }
    })
  }

  test('REGRESIÓN: ?dryRun=maybe → 400 (adivinar es lo que hacía que "0" activara el dry-run)', async () => {
    const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv', '?dryRun=maybe')
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'INVALID_PARAM')
    assert.match(r.body.error, /true\/1\/yes\/on/)
  })

  test('?dryRun enviado dos veces → 400, no un array silenciosamente ignorado', async () => {
    const r = await subir(CSV, 'popular-ahorro-177.csv', 'text/csv', '?dryRun=true&dryRun=false')
    assert.equal(r.status, 400)
    assert.equal(r.body.code, 'INVALID_PARAM')
  })

  test('dryRun también se acepta como campo multipart', async () => {
    const fd = new FormData()
    fd.append('file', new Blob([CSV], { type: 'text/csv' }), 'popular-ahorro-177.csv')
    fd.append('dryRun', 'true')
    const r = await req(app.baseUrl, '/pipeline', { method: 'POST', body: fd })
    assert.equal(r.status, 200)
    assert.equal(r.body.dry_run, true)
  })
})

describe('POST /pipeline — tipos de archivo no soportados', () => {
  test('REGRESIÓN: subir un .docx → 415, no 500', async () => {
    const r = await subir(Buffer.from('PK contenido falso de docx'), 'contrato.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    assert.equal(r.status, 415, `se esperaba 415, llegó ${r.status}: ${r.raw.slice(0, 200)}`)
    assert.match(r.contentType, /application\/json/)
    assert.equal(r.body.code, 'UNSUPPORTED_FILE_TYPE')
    assert.match(r.body.error, /Unsupported file type: \.docx/)
    assert.match(r.body.error, /Allowed: pdf, csv, xls, xlsx/)
  })

  test('otras extensiones rechazadas dan también 415', async () => {
    for (const name of ['imagen.png', 'script.sh', 'archivo.zip', 'sin-extension']) {
      const r = await subir(Buffer.from('x'), name, 'application/octet-stream')
      assert.equal(r.status, 415, `${name} debe dar 415, llegó ${r.status}`)
    }
  })

  test('las extensiones soportadas SÍ pasan el filtro de subida', async () => {
    // .pdf no lleva a un parseo válido aquí (haría falta poppler y un PDF de
    // verdad), pero debe pasar el fileFilter: el error ya no puede ser 415.
    const r = await subir(Buffer.from('%PDF-1.4 no es un PDF real'), 'estado.pdf', 'application/pdf')
    assert.notEqual(r.status, 415, 'el .pdf está en la lista de extensiones aceptadas')
  })
})

describe('POST /pipeline — el nombre de archivo es texto del cliente', () => {
  test('un originalname con travesía de rutas no escapa del temporal ni del campo source_file', async () => {
    const r = await subir(CSV, '../../../../etc/cron.d/popular-ahorro-177.csv', 'text/csv')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(r.body.persisted, true)
    assert.ok(!JSON.stringify(r.body).includes('/etc/cron.d'), 'la ruta no puede sobrevivir en la respuesta')
  })
})
