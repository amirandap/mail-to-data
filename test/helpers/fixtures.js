'use strict'
/**
 * test/helpers/fixtures.js — constructores de fixtures SINTÉTICOS.
 *
 * Ningún dato de cliente entra aquí ni en `test/fixtures/`. Todo lo que se
 * parsea en las pruebas está escrito a mano desde el formato que documenta el
 * propio código de producción (la cabecera JSDoc de cada parser / template).
 *
 * Reparto deliberado:
 *   · `test/fixtures/*`  → fixtures de DOCUMENTO (CSV, XML, texto de PDF). Es
 *     donde aterrizaría un archivo real filtrado, así que es lo que audita el
 *     job `fixtures-guard` del CI.
 *   · este archivo       → fixtures ESTRUCTURADOS (mensajes de correo, libros
 *     de Excel generados en memoria). Un XLSX es binario: se genera en un
 *     directorio temporal en cada ejecución y NUNCA se commitea.
 *
 * Ver `test/README.md` para la regla de anonimización de longitud fija.
 */

const fs   = require('fs')
const os   = require('os')
const path = require('path')

const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures')

/** Marca obligatoria en la cabecera de todo fixture de documento. */
const SYNTHETIC_MARKER = 'SINTÉTICO — ningún dato de cliente.'

/** Lee un fixture de `test/fixtures/` como texto. */
function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')
}

/** Lee un fixture de `test/fixtures/` como Buffer (para subirlo por HTTP). */
function readFixtureBuffer(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name))
}

/** Lista los fixtures de documento. */
function listFixtures() {
  return fs.readdirSync(FIXTURES_DIR).filter(f => !f.startsWith('.'))
}

// ─────────────────────────────────────────────────────────────────────────────
// Directorios temporales
// ─────────────────────────────────────────────────────────────────────────────

/** Directorio temporal propio de una prueba. El llamador lo borra en un finally. */
function tmpDir(prefix = 'eps-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function rmDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true })
}

// ─────────────────────────────────────────────────────────────────────────────
// Libros de Excel sintéticos (Banreservas)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Escribe una matriz como .xlsx en `dir` y devuelve { filePath, buffer }.
 * Se usa `XLSX.utils.aoa_to_sheet` justamente para no tener que commitear un
 * binario: el libro se construye en cada ejecución.
 */
function writeXlsx(dir, fileName, aoa) {
  const XLSX = require('xlsx')
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Hoja1')
  const filePath = path.join(dir, fileName)
  XLSX.writeFile(wb, filePath)
  return { filePath, buffer: fs.readFileSync(filePath) }
}

/**
 * Matriz de un export "MovimientosDeCuenta" LEGÍTIMO de Banreservas.
 *
 * Las dos marcas estructurales que exige `banreservas-xls.detect()`:
 *   · la etiqueta "Número de cuenta" en el bloque de cabecera
 *   · una fila cuyo SEGUNDO campo sea exactamente "Fecha"
 *
 * Posiciones de columna (las que lee `parse()`): 1=fecha, 2=descripción,
 * 4=débito, 6=crédito, 8=balance.
 */
function banreservasSheetLegit() {
  return [
    ['', 'MovimientosDeCuenta',  '',                    '', '',         '', '',          '', ''],
    ['', 'Número de cuenta',     '',                    '', '',         '', '',          '', ''],
    ['', '000000000',            '',                    '', '',         '', '',          '', ''],
    ['', '',                     '',                    '', '',         '', '',          '', ''],
    ['', 'Fecha',                'Descripción',         '', 'Débito',   '', 'Crédito',   '', 'Balance'],
    ['', '02/01/2026',           'DEPOSITO NOMINA',     '', '',         '', '45,250.00', '', '100,000.00'],
    ['', '03/01/2026',           'PAGO PROVEEDOR ACME', '', '1,180.00', '', '',          '', '98,820.00'],
  ]
}

/**
 * Matriz de OTRO banco con las columnas EXACTAMENTE en las mismas posiciones,
 * pero sin ninguna de las dos marcas de Banreservas. Es el archivo que antes se
 * importaba entero etiquetado como Banreservas.
 */
function banreservasSheetImpostor() {
  return [
    ['', 'Movimientos de la cuenta', '',                    '', '',         '', '',          '', ''],
    ['', 'Cuenta No.',               '',                    '', '',         '', '',          '', ''],
    ['', '000000000',                '',                    '', '',         '', '',          '', ''],
    ['', '',                         '',                    '', '',         '', '',          '', ''],
    ['', 'Fecha Valor',              'Descripción',         '', 'Débito',   '', 'Crédito',   '', 'Balance'],
    ['', '02/01/2026',               'DEPOSITO NOMINA',     '', '',         '', '45,250.00', '', '100,000.00'],
    ['', '03/01/2026',               'PAGO PROVEEDOR ACME', '', '1,180.00', '', '',          '', '98,820.00'],
  ]
}

// ─────────────────────────────────────────────────────────────────────────────
// Correos sintéticos — uno por template
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Un mensaje por cada uno de los nueve templates de `email-parsers/templates/`.
 *
 * Cada cuerpo está copiado del bloque "Body pattern" de la cabecera del propio
 * template, con nombres y números inventados: es el happy path documentado, y
 * es lo que no se puede romper. La clave del objeto ES el id del template que
 * debe reconocerlo.
 */
const EMAIL_HAPPY_PATH = {
  'popular-consumo': {
    from:    'notificaciones@popularenlinea.com',
    subject: 'Notificacion de Consumo',
    text:    'Gracias por utilizar su TARJETA DE CREDITO, terminada en 1234. ' +
             'Monto Moneda Fecha Comercio Estatus ' +
             'RD$1,180.00 Peso dominicano 26/04/2026 SUPERMERCADO SINTETICO Aprobada',
    date:    '2026-04-26T14:08:00-04:00',
    expect:  { monto: -1180, moneda: 'DOP', tipo: 'gasto', flujo: 'debito', banco_id: 'popular' },
  },

  'popular-pago-instante-saliente': {
    from:    'NOTIFICACIONES@POPULARENLINEA.COM',
    subject: 'Notificaciones Pagos al Instante transferencia enviada',
    text:    'Estimado (a) SR NOMBRE SINTETICO ' +
             'Le informamos que su transacción por pagos al instante fue enviada satisfactoriamente. ' +
             'Beneficiario: NOMBRE BENEFICIARIO ' +
             'Cuenta o Producto:******_0000 ' +
             'Monto: RD$ 4,000.00 ' +
             'Fecha: 1/4/2026',
    date:    '2026-04-01T10:00:00-04:00',
    expect:  { monto: -4000, moneda: 'DOP', tipo: 'transferencia', flujo: 'debito', banco_id: 'popular' },
  },

  'scotiabank-tc': {
    from:    'alertas@scotiabank.com',
    subject: 'Uso de tarjeta de crédito',
    text:    'Se realizó una autorización por un monto de $890.00 DOP en COMERCIO SINTETICO - AB ' +
             'con su Tarjeta de Crédito Scotiabank ***1111 a las 02:08 pm AST',
    date:    '2026-04-26T14:08:00-04:00',
    expect:  { monto: -890, moneda: 'DOP', tipo: 'gasto', flujo: 'debito', banco_id: 'scotiabank' },
  },

  'scotiabank-transferencia-propia': {
    from:    'alertas@scotiabank.com',
    subject: 'Transferencias a cuentas propias',
    text:    'Se realizó una transferencia por un monto de $30,000.00 DOP ' +
             'desde la cuenta terminada en ***4444 ' +
             'hasta Tarjeta de Crédito ***1111 a las 08:00 am AST.',
    date:    '2026-04-26T08:00:00-04:00',
    expect:  { monto: -30000, moneda: 'DOP', tipo: 'transferencia', flujo: 'debito', banco_id: 'scotiabank' },
  },

  'scotiabank-pago-instante': {
    from:    'alertas@scotiabank.com',
    subject: 'Pago al Instante recibido',
    text:    'Ha recibido un crédito a su cuenta ***4444 por un Pago al Instante ' +
             'realizado desde BANCO SINTETICO por valor de $210,000.00 DOP.',
    date:    '2026-04-26T09:00:00-04:00',
    expect:  { monto: 210000, moneda: 'DOP', tipo: 'ingreso', flujo: 'credito', banco_id: 'scotiabank' },
  },

  'scotiabank-pago-instante-saliente': {
    from:    'alertas@scotiabank.com',
    subject: 'Pago al Instante enviado',
    text:    'Se ha realizado un Pago al Instante desde su cuenta ***4444 ' +
             'por valor de $50,000.00 DOP a favor de NOMBRE BENEFICIARIO.',
    date:    '2026-04-26T09:30:00-04:00',
    expect:  { monto: -50000, moneda: 'DOP', tipo: 'transferencia', flujo: 'debito', banco_id: 'scotiabank' },
  },

  'banreservas-aviso': {
    from:    'TuBanco@banreservas.com',
    subject: 'Aviso de transferencia en el país',
    text:    'Cuenta Origen Titular: EMPRESA SINTETICA SRL Número de cuenta: 0000000000 ' +
             'Cuenta Destino Titular: BENEFICIARIO SINTETICO SRL Número de cuenta: 0000000001 ' +
             'Datos de la operación Concepto: Servicio de ejemplo ' +
             'Monto: DOP 1,500.00 Impuesto: DOP 2.25 Comisión: DOP 100.00 ' +
             'Fecha de creación: 01/11/2025 14:05:23 ' +
             'Resultado: Estado: Exitoso Transacción: 1000001 Referencia: 41000000001',
    date:    '2025-11-01T14:05:23-04:00',
    expect:  { monto: -1500, moneda: 'DOP', tipo: 'transferencia', flujo: 'debito', banco_id: 'banreservas' },
  },

  'banreservas-recibo': {
    from:    'NotificacionesTuBancoApp@banreservas.com',
    subject: 'Recibo de la transacción',
    text:    'Monto: DOP 2,000.00 | Transacción: Transferencia a Tercero | ' +
             'Origen: TITULAR SINTETICO, Cuenta de ahorro DOP ** - 2222 | ' +
             'Destino: BENEFICIARIO SINTETICO, Cuenta de ahorro DOP ** - 3333 | ' +
             'Fecha de transacción: 26 de Abril 2026 - 06:56 PM | ' +
             'Impuestos: DOP 3.00 | Número de transacción: 200000000001',
    date:    '2026-04-26T18:56:00-04:00',
    expect:  { monto: -2000, moneda: 'DOP', tipo: 'transferencia', flujo: 'debito', banco_id: 'banreservas' },
  },

  'banreservas-nomina': {
    from:    'notificaciones@Banreservas.com',
    subject: 'Notificaciones Banreservas',
    text:    'Notificación de Pago de Nómina. ' +
             'Su cuenta **2222, presenta un pago de nómina por DOP 45,250.00 el 23 Mar11:58',
    date:    '2026-03-23T11:58:00-04:00',
    expect:  { monto: 45250, moneda: 'DOP', tipo: 'nomina', flujo: 'credito', banco_id: 'banreservas' },
  },
}

module.exports = {
  FIXTURES_DIR,
  SYNTHETIC_MARKER,
  readFixture,
  readFixtureBuffer,
  listFixtures,
  tmpDir,
  rmDir,
  writeXlsx,
  banreservasSheetLegit,
  banreservasSheetImpostor,
  EMAIL_HAPPY_PATH,
}
