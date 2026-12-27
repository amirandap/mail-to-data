'use strict'
/**
 * schemas.js — contratos de request/response de la API, MÁS un validador que
 * de verdad los ejecuta.
 *
 * Estos objetos se devuelven tal cual desde `GET /schemas/*`, así que son
 * documentación pública: si describen algo que el sistema no emite, mienten.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * POR QUÉ HAY UN VALIDADOR AQUÍ
 * ─────────────────────────────────────────────────────────────────────────────
 * Estos esquemas eran decorativos: declaraban `additionalProperties: false` y
 * enums, no había ninguna librería de validación en el repo, y los endpoints
 * solo hacían `res.json(schema)`. Nada comprobaba nada. Resultado medible:
 *
 *   - Los templates de correo emitían `kind`, `referencia` y `cuenta_destino`,
 *     tres propiedades que el esquema prohibía explícitamente.
 *   - `detectMoneda()` de email-parsers puede devolver 'EUR', que el enum no
 *     admitía.
 *
 * `validateTransaction()` es un validador MÍNIMO escrito a mano: cubre
 * `required`, `type`, `enum`, `properties` y `additionalProperties`, que es todo
 * lo que estos esquemas usan. No pretende ser JSON Schema completo. Se escribió
 * a mano a propósito: el repo no tiene dependencias de desarrollo y añadir `ajv`
 * es decisión del dueño, no de un parche.
 *
 * NO está cableado en las rutas: las rutas son de otro módulo y meter una
 * validación dura en un endpoint en producción es un cambio de comportamiento,
 * no una corrección. Se exporta para que quien decida lo enganche.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * FUENTES ÚNICAS
 * ─────────────────────────────────────────────────────────────────────────────
 * Ningún enum de este archivo se escribe a mano dos veces:
 *   file_type → STORED_FILE_TYPES de file-types.js
 *   bank_id   → BANK_IDS de banks.js
 *   tipo      → TX_TIPOS (definido aquí, lo importa db.js para su CHECK)
 *   moneda    → MONEDAS  (definido aquí)
 */

const { BANK_IDS, SUPPORTED_BANK_IDS } = require('./banks')
const { STORED_FILE_TYPES }            = require('./file-types')

// ── Constantes de dominio ─────────────────────────────────────────────────────

/**
 * Monedas que el sistema puede emitir.
 *
 * 'EUR' está aquí porque `detectMoneda()` (email-parsers/templates/_helpers.js)
 * la devuelve ante un '€' o un 'EUR' en el cuerpo del correo. La alternativa era
 * rechazarla, pero eso significa cambiar el detector para que un correo en euros
 * se parsee como pesos, que es peor: preferimos un dato raro y visible a un dato
 * silenciosamente incorrecto. La columna `moneda` de la base no tiene CHECK, así
 * que ya lo aceptaba de hecho; ahora el esquema lo dice.
 */
const MONEDAS = ['DOP', 'USD', 'EUR']

/**
 * Clasificación de una transacción. Debe coincidir EXACTAMENTE con el CHECK de
 * `bank_transactions.tipo`, que db.js deriva de aquí vía `tipoCheckSql()`.
 */
const TX_TIPOS = ['gasto', 'ingreso', 'transferencia', 'nomina']

/**
 * Qué representa un objeto parseado desde un correo.
 * 'statement' marca un aviso de "su estado de cuenta está disponible": NO es una
 * transacción y `email-parsers/pipeline.js` lo descarta.
 */
const TX_KINDS = ['transaction', 'statement']

/** Cláusula CHECK de SQLite para `tipo`, derivada de TX_TIPOS. */
function tipoCheckSql(column = 'tipo') {
  return `CHECK(${column} IN (${TX_TIPOS.map(t => `'${t}'`).join(', ')}))`
}

// ── Sub-esquemas compartidos ──────────────────────────────────────────────────

/** Aviso no fatal emitido por un parser: `warn()` de parsers/utils/common.js. */
const WarningSchema = {
  type: 'object',
  required: ['code', 'detail'],
  properties: {
    code:   { type: 'string', description: 'Código estable, p. ej. SIGN_UNDETERMINED' },
    detail: { type: 'string', description: 'Explicación legible' },
  },
  additionalProperties: false,
}

/**
 * Transacción bancaria — la forma REAL que emiten los parsers de archivo y los
 * de correo.
 *
 * Las propiedades marcadas "(correo)" solo aparecen en transacciones que vienen
 * de un aviso por email; las marcadas "(csv)" solo en exports CSV. Todas son
 * opcionales: solo `fecha`, `concepto` y `monto` son obligatorias.
 */
const BankTransactionSchema = {
  type: 'object',
  required: ['fecha', 'concepto', 'monto'],
  properties: {
    fecha:          { type: 'string',            description: 'Fecha de la transacción DD/MM/YYYY' },
    fecha_us:       { type: ['string', 'null'],  description: 'Fecha de la transacción MM/DD/YYYY' },
    fecha_iso:      { type: ['string', 'null'],  description: 'Fecha de la transacción YYYY-MM-DD (forma ordenable)' },
    concepto:       { type: 'string',            description: 'Comercio / descripción' },
    monto:          { type: 'number',            description: 'Monto (negativo = débito)' },
    moneda:         { type: 'string', enum: MONEDAS, description: 'Moneda' },
    tarjeta_cuenta: { type: ['string', 'null'],  description: 'Identificador de tarjeta o cuenta (normalmente los últimos 4)' },
    destino:        { type: ['string', 'null'],  description: 'Contraparte de la transferencia, si la hay' },
    cuenta_destino: { type: ['string', 'null'],  description: '(correo) Número de cuenta destino de una transferencia' },
    referencia:     { type: ['string', 'null'],  description: '(correo) Número de referencia/confirmación del banco' },
    direccion:      { type: ['string', 'null'],  description: 'Dirección POSTAL del comercio o beneficiario, cuando el documento la trae. No confundir con `flujo`.' },
    origen:         { type: ['string', 'null'],  description: '(correo) Contraparte que ENVÍA el dinero. Antes los avisos de crédito guardaban el remitente en `destino`, invirtiendo el significado del campo.' },
    total:          { type: ['number', 'null'],  description: 'Balance corrido o subtotal' },
    banco:          { type: ['string', 'null'],  description: 'Nombre del banco tal como lo emite la fuente. Los templates de correo emiten el display name ("Scotiabank") porque así lo consumen los clientes vivos; usa `banco_id` para agrupar.' },
    banco_id:       { type: ['string', 'null'],  enum: [...BANK_IDS, null], description: 'Id canónico de banco (banks.js). ESTE es el campo estable para agrupar y enrutar.' },
    /**
     * `flujo` es la dirección CONTABLE del movimiento, separada de `tipo` a
     * propósito: `tipo` mezcla eje contable (ingreso/gasto) con categoría
     * (transferencia/nomina), así que filtrar por `tipo === 'ingreso'` perdía
     * las nóminas. `flujo` responde solo "¿entra o sale dinero?" y es de donde
     * `buildTransaction` deriva el signo de `monto`.
     *
     * Se llama `flujo` y no `direccion` porque `direccion` ya significa
     * dirección postal en este mismo esquema.
     */
    flujo:          { type: ['string', 'null'],  enum: ['credito', 'debito', null], description: 'Dirección contable: credito = entra dinero, debito = sale. De aquí se deriva el signo de `monto`.' },
    id_externo:     { type: ['string', 'null'],  description: '(correo) Hash estable de la transacción, para que un reintento del caller no la duplique.' },
    tipo:           { type: ['string', 'null'],  enum: [...TX_TIPOS, null] },
    kind:           { type: ['string', 'null'],  enum: [...TX_KINDS, null], description: '(correo) "statement" = aviso de estado disponible, no es una transacción' },
    signo_indeterminado: { type: ['boolean', 'null'], description: '(csv) true = no se pudo determinar el signo; `monto` va sin signo' },
    metodo_signo:   { type: ['string', 'null'],  description: '(csv) Cómo se dedujo el signo: delta de balance o palabra clave' },
    warnings:       { type: ['array', 'null'], items: WarningSchema, description: 'Avisos no fatales del parser para esta fila' },
  },
  additionalProperties: false,
}

// ── Endpoint 1: POST /bank-statements ─────────────────────────────────────────

/** Request: multipart/form-data with fields:
 *   file          — required  — CSV, XLS/XLSX, or PDF bank statement
 *   layout_text   — optional  — pre-extracted pdftotext -layout output (PDF only)
 *   raw_text      — optional  — pre-extracted pdftotext output (PDF only)
 */
const BankStatementRequestSchema = {
  type: 'object',
  required: ['file'],
  properties: {
    file:        { type: 'string', format: 'binary', description: 'CSV, XLS/XLSX, or PDF bank statement' },
    layout_text: { type: 'string', description: 'Pre-extracted pdftotext -layout output (PDF only)' },
    raw_text:    { type: 'string', description: 'Pre-extracted pdftotext raw output (PDF only)' },
  },
}

const BillingInfoSchema = {
  type: ['object', 'null'],
  properties: {
    fechaLimitePago:   { type: ['string', 'null'], description: 'Payment due date YYYY-MM-DD' },
    pagoMinimoDop:     { type: ['number', 'null'] },
    pagoMinimoUsd:     { type: ['number', 'null'] },
    balanceCorteDop:   { type: ['number', 'null'] },
    balanceCorteUsd:   { type: ['number', 'null'] },
  },
}

/**
 * Cuadre del estado: los parsers de PDF suman las transacciones y las comparan
 * con los totales impresos en la cabecera/pie del documento. Que no cuadre no
 * invalida el parseo, pero el consumidor tiene derecho a saberlo.
 */
const VerificationSchema = {
  type: ['object', 'null'],
  properties: {
    ok:          { type: ['boolean', 'null'], description: 'true = la suma parseada cuadra con los totales impresos' },
    expected:    { type: ['number', 'null'],  description: 'Total impreso en el documento' },
    computed:    { type: ['number', 'null'],  description: 'Total calculado sumando las transacciones parseadas' },
    diferencia:  { type: ['number', 'null'],  description: 'computed - expected' },
    tolerancia:  { type: ['number', 'null'],  description: 'Margen aceptado (EPSILON del parser)' },
    detalle:     { type: ['string', 'null'],  description: 'Explicación legible cuando no cuadra o no se pudo verificar' },
  },
}

const BankStatementResponseSchema = {
  type: 'object',
  required: ['file_type', 'transactions', 'meta'],
  properties: {
    file_type:    { type: 'string', enum: STORED_FILE_TYPES, description: "Tipo almacenado: un .xlsx se reporta como 'xls' (file-types.js)" },
    banco:        { type: ['string', 'null'], description: 'Id canónico de banco (banks.js)' },
    cuenta:       { type: ['string', 'null'] },
    moneda:       { type: 'string', enum: MONEDAS, default: 'DOP' },
    fecha_corte:  { type: ['string', 'null'], description: 'Statement cutoff date YYYY-MM-DD' },
    bank_id:      { type: ['string', 'null'], enum: [...BANK_IDS, null], description: `Id interno de banco. Con parser: ${SUPPORTED_BANK_IDS.join(', ')}` },
    card_type:    { type: ['string', 'null'] },
    card_last4:   { type: ['string', 'null'] },
    billing:      BillingInfoSchema,
    verification: VerificationSchema,
    warnings:     { type: ['array', 'null'], items: WarningSchema, description: 'Avisos no fatales del parser sobre el estado completo' },
    transactions: { type: 'array', items: BankTransactionSchema },
    meta: {
      type: 'object',
      required: ['statement_id', 'tx_count'],
      properties: {
        statement_id: { type: ['integer', 'null'], description: 'ID en la tabla bank_statements (null en dry-run)' },
        source_file:  { type: 'string' },
        tx_count:     { type: 'integer' },
        deduped:      { type: ['boolean', 'null'], description: 'true = este estado ya existía y se reutilizó su statement_id' },
      },
    },
  },
}

// ── Endpoint 2: POST /invoices ────────────────────────────────────────────────

/** Request: multipart/form-data with field:
 *   file  — required  — bill/invoice PDF
 */
const InvoiceRequestSchema = {
  type: 'object',
  required: ['file'],
  properties: {
    file: { type: 'string', format: 'binary', description: 'Bill/invoice PDF' },
  },
}

const InvoiceResponseSchema = {
  type: 'object',
  required: ['provider', 'template', 'meta'],
  properties: {
    provider:          { type: ['string', 'null'], description: 'Detected provider slug, e.g. altice, claro' },
    template:          { type: ['string', 'null'], description: 'Template/parser slug used' },
    fecha_vencimiento: { type: ['string', 'null'], description: 'Due date DD/MM/YYYY' },
    monto_factura:     { type: ['number', 'null'], description: 'Invoice amount' },
    balance:           { type: ['number', 'null'], description: 'Balance due' },
    warnings:          { type: ['array', 'null'], items: WarningSchema },
    meta: {
      type: 'object',
      required: ['invoice_id'],
      properties: {
        invoice_id:  { type: ['integer', 'null'], description: 'ID in parsing-api invoices table' },
        source_file: { type: 'string' },
      },
    },
  },
}

// ── Endpoint 3: POST /purchase-orders ─────────────────────────────────────────

/** Request: multipart/form-data with fields:
 *   file          — required  — client purchase order PDF
 *   cliente_email — optional  — sender's email, passthrough for caller's dedup key
 *   email_body    — optional  — plain-text email body; some senders put the full
 *                    structured PO data directly in the email instead of the PDF
 *   system_prompt — optional  — override for the built-in extraction system prompt.
 *                    Intended for a caller that owns a tenant's own `prompt_versions`
 *                    table (this service stores no prompts of its own — see the
 *                    header comment in parsers/purchase-order-ai.js).
 *   tool_schema   — optional  — JSON-encoded string of a full JSON Schema to use as
 *                    the extraction tool's input_schema instead of the built-in one.
 *                    Invalid JSON returns 400.
 *   model         — optional  — override for the built-in Claude model.
 *   context_extra — optional  — opaque extra context text appended to the prompt
 *                    (e.g. a product catalog or known product-name mappings).
 */
const PurchaseOrderRequestSchema = {
  type: 'object',
  required: ['file'],
  properties: {
    file:          { type: 'string', format: 'binary', description: 'Client purchase order PDF' },
    cliente_email: { type: 'string', description: "Sender's email, passthrough for caller's dedup key" },
    email_body:    { type: 'string', description: 'Plain-text email body considered alongside the PDF' },
    system_prompt: { type: 'string', description: 'Override for the built-in extraction system prompt' },
    tool_schema:   { type: 'string', description: 'JSON-encoded full JSON Schema, overrides the built-in extraction tool input_schema' },
    model:         { type: 'string', description: 'Override for the built-in Claude model' },
    context_extra: { type: 'string', description: 'Opaque extra context text appended to the prompt (e.g. product catalog / known mappings)' },
  },
}

const PurchaseOrderLineSchema = {
  type: 'object',
  required: ['producto', 'cantidad', 'precio_unitario', 'producto_id'],
  properties: {
    producto:        { type: 'string', description: 'Product description/SKU as printed' },
    cantidad:        { type: ['number', 'null'] },
    precio_unitario: { type: ['number', 'null'] },
    producto_id:     { type: ['integer', 'null'], description: 'Internal Odoo product ID, only set when a product catalog/mappings context was supplied and confidently matched' },
  },
  additionalProperties: false,
}

const PurchaseOrderResponseSchema = {
  type: 'object',
  required: ['po_number', 'cliente_nombre', 'cliente_rnc', 'direccion_envio', 'direccion_facturacion', 'fecha_orden', 'fecha_entrega', 'monto_estimado', 'lineas', 'meta'],
  properties: {
    po_number:      { type: ['string', 'null'], description: 'Purchase order number, e.g. OC-00001' },
    cliente_nombre: { type: ['string', 'null'], description: 'Client name as it appears on the doc, e.g. the customer name' },
    cliente_rnc:    { type: ['string', 'null'], description: "The CLIENT's own RNC/tax ID (digits only), never the RNC of the company that runs this service; null if the only RNC on the doc is the caller's" },
    direccion_envio:       { type: ['string', 'null'], description: 'Physical delivery/shipping address (may differ from billing when a central office orders for a property)' },
    direccion_facturacion: { type: ['string', 'null'], description: 'Billing address of the ordering entity (tied to cliente_nombre / cliente_rnc)' },
    fecha_orden:    { type: ['string', 'null'], description: 'Order date YYYY-MM-DD' },
    fecha_entrega:  { type: ['string', 'null'], description: 'Delivery date YYYY-MM-DD' },
    monto_estimado: { type: ['number', 'null'], description: 'Estimated total order amount' },
    lineas:         { type: 'array', items: PurchaseOrderLineSchema },
    meta: {
      type: 'object',
      required: ['source_file', 'extraction_source'],
      properties: {
        source_file:       { type: 'string' },
        extraction_source: { type: 'string', enum: ['claude-vision'] },
      },
    },
  },
}

// ── Validador mínimo ──────────────────────────────────────────────────────────
// Soporta exactamente lo que estos esquemas usan: type, enum, required,
// properties, additionalProperties, items. Nada más — si un esquema futuro
// necesita `pattern`, `minimum` o `oneOf`, hay que añadirlo aquí a conciencia,
// no asumir que ya funciona.

/** Nombre de tipo JSON Schema de un valor. */
function jsonTypeOf(value) {
  if (value === null)          return 'null'
  if (Array.isArray(value))    return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value // 'string' | 'boolean' | 'object' | 'undefined' | 'function'
}

/** ¿El valor satisface `type` (que puede ser string o array de strings)? */
function typeMatches(value, type) {
  if (type === undefined) return true
  const allowed = Array.isArray(type) ? type : [type]
  const actual  = jsonTypeOf(value)
  if (allowed.includes(actual)) return true
  // Un entero también satisface 'number'.
  if (actual === 'integer' && allowed.includes('number')) return true
  return false
}

function err(path, code, message) {
  return { path: path || '(root)', code, message }
}

/**
 * Valida un valor contra uno de los esquemas de este archivo.
 * @param {object} schema
 * @param {*} value
 * @param {string} [path] prefijo para los mensajes de error
 * @returns {Array<{path:string, code:string, message:string}>}
 */
function validateAgainst(schema, value, path = '') {
  const errors = []
  if (!schema || typeof schema !== 'object') return errors

  if (!typeMatches(value, schema.type)) {
    const want = Array.isArray(schema.type) ? schema.type.join('|') : schema.type
    errors.push(err(path, 'type', `se esperaba ${want}, llegó ${jsonTypeOf(value)}`))
    return errors // sin el tipo correcto, el resto de comprobaciones no dice nada útil
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(err(path, 'enum', `valor ${JSON.stringify(value)} no está en [${schema.enum.map(v => JSON.stringify(v)).join(', ')}]`))
  }

  const actual = jsonTypeOf(value)

  if (actual === 'object') {
    for (const key of schema.required || []) {
      if (value[key] === undefined) {
        errors.push(err(path ? `${path}.${key}` : key, 'required', 'propiedad requerida ausente'))
      }
    }
    const props = schema.properties || {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          errors.push(err(path ? `${path}.${key}` : key, 'additionalProperties', 'propiedad desconocida'))
        }
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (value[key] === undefined) continue
      errors.push(...validateAgainst(sub, value[key], path ? `${path}.${key}` : key))
    }
  }

  if (actual === 'array' && schema.items) {
    value.forEach((item, i) => {
      errors.push(...validateAgainst(schema.items, item, `${path}[${i}]`))
    })
  }

  return errors
}

/**
 * Valida una transacción bancaria contra `BankTransactionSchema`.
 *
 * Distingue dos cosas a propósito:
 *   - `errors`   → la fila viola el contrato (tipo mal, enum inválido,
 *                  propiedad desconocida, requerido ausente). `valid` = false.
 *   - `warnings` → la fila es válida pero huele mal. Hoy solo una: `banco` con
 *                  un valor que no es un id canónico de banks.js. No se convierte
 *                  en error porque los templates de correo todavía emiten
 *                  'Popular'/'Scotiabank' en vez de 'popular'/'scotiabank', y
 *                  romper ocho templates desde un validador no es una corrección.
 *
 * @param {object} row
 * @returns {{valid:boolean, errors:Array<{path,code,message}>, warnings:Array<{path,code,message}>}}
 */
function validateTransaction(row) {
  const errors   = validateAgainst(BankTransactionSchema, row, '')
  const warnings = []

  if (row && typeof row === 'object' && !Array.isArray(row)) {
    const banco = row.banco
    if (typeof banco === 'string' && banco && !BANK_IDS.includes(banco)) {
      warnings.push(err(
        'banco',
        'non-canonical-bank',
        `'${banco}' no es un id canónico de banks.js (${BANK_IDS.join(', ')}). ` +
        `Usa bankId() para normalizarlo antes de persistir.`
      ))
    }
  }

  return { valid: errors.length === 0, errors, warnings }
}

/** Igual que `validateTransaction`, para una respuesta completa de /bank-statements. */
function validateBankStatementResponse(payload) {
  const errors = validateAgainst(BankStatementResponseSchema, payload, '')
  return { valid: errors.length === 0, errors, warnings: [] }
}

/** Igual, para una respuesta de /purchase-orders. */
function validatePurchaseOrderResponse(payload) {
  const errors = validateAgainst(PurchaseOrderResponseSchema, payload, '')
  return { valid: errors.length === 0, errors, warnings: [] }
}

module.exports = {
  // Constantes (fuentes únicas)
  MONEDAS,
  TX_TIPOS,
  TX_KINDS,
  tipoCheckSql,

  // Esquemas
  WarningSchema,
  VerificationSchema,
  BankTransactionSchema,
  BankStatementRequestSchema,
  BankStatementResponseSchema,
  InvoiceRequestSchema,
  InvoiceResponseSchema,
  PurchaseOrderRequestSchema,
  PurchaseOrderLineSchema,
  PurchaseOrderResponseSchema,

  // Validación en runtime
  validateAgainst,
  validateTransaction,
  validateBankStatementResponse,
  validatePurchaseOrderResponse,
}
