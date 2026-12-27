'use strict'
/**
 * Shared helpers for email templates.
 *
 * Este módulo es la frontera común de los ocho templates de correo. Antes cada
 * template repetía el mismo esqueleto (bodyOneLine → regex → `Math.abs` →
 * literal de 11 claves) y ya habían divergido entre sí (unos truncaban el
 * concepto, otros no; unos emitían `referencia`, otros no; unos verificaban el
 * estado de la transacción, seis no). `defineTemplate()` + `buildTransaction()`
 * fijan ese esqueleto para que la divergencia sea imposible por construcción.
 *
 * Reglas duras:
 *   - El dinero se parsea SIEMPRE con `money.js` (un solo `parseMonto` en el repo).
 *   - La identidad del banco sale SIEMPRE de `banks.js`, por dominio real de la
 *     cabecera From, nunca por substring de la cabecera completa.
 *   - El signo del monto lo deriva `buildTransaction` de `flujo`
 *     ('credito' → +, 'debito' → −). Ningún template escribe `Math.abs`.
 *   - Toda transacción sale con el MISMO shape: todas las claves presentes,
 *     `null` cuando no aplique.
 */

const crypto = require('crypto')
const { parseMonto } = require('../../money')
const { bankFromEmail, bankId, fromDomain } = require('../../banks')

/**
 * Truncado defensivo del cuerpo. Ninguna regex de template ve más que esto,
 * así que el coste de cualquier regex futura queda acotado por construcción
 * aunque alguien reintroduzca un cuantificador ambiguo.
 */
const MAX_BODY_CHARS = 20000

/** Techo del HTML de entrada, antes incluso de convertirlo a texto. */
const MAX_HTML_CHARS = 200000

/** Longitud máxima de un campo de texto libre (concepto, destino, titular…). */
const MAX_FIELD_CHARS = 200

// ─────────────────────────────────────────────────────────────────────────────
// HTML → texto
// ─────────────────────────────────────────────────────────────────────────────

const NAMED_ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
  ndash: '-', mdash: '—', hellip: '…', laquo: '«', raquo: '»',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ',
  uuml: 'ü', Uuml: 'Ü', euro: '€', pound: '£', yen: '¥', cent: '¢',
  copy: '©', reg: '®', deg: '°', middot: '·', bull: '•', dollar: '$',
}

/**
 * Decodifica entidades HTML, incluidas las NUMÉRICAS.
 * Antes sólo se decodificaban seis con nombre, así que `RD&#36;1,234.56`
 * (que es como escapan el símbolo de peso varias plantillas de correo bancario)
 * no producía transacción: el `$` nunca aparecía en el texto.
 */
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_, dec) => codePoint(parseInt(dec, 10)))
    .replace(/&([a-z][a-z0-9]{1,10});/gi, (m, name) => {
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name)) return NAMED_ENTITIES[name]
      const lower = name.toLowerCase()
      if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) return NAMED_ENTITIES[lower]
      return m
    })
}

function codePoint(n) {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return ''
  try { return String.fromCodePoint(n) } catch (_) { return '' }
}

/**
 * Elimina bloques `<tag>…</tag>` (y comentarios) con un escaneo LINEAL.
 *
 * La forma obvia —`/<style[\s\S]*?<\/style>/g`— es cuadrática sobre un HTML
 * con muchas etiquetas sin cerrar: cada apertura vuelve a escanear hasta el
 * final buscando un cierre que no existe. Con el techo de 900 KB que admite el
 * cuerpo de la petición eso son decenas de segundos de CPU en un hilo único.
 * `indexOf` recorre el documento una sola vez.
 */
function stripBlocks(input, open, close) {
  const s = String(input)
  const lower = s.toLowerCase()
  let out = '', i = 0
  for (;;) {
    const a = lower.indexOf(open, i)
    if (a === -1) break
    const b = lower.indexOf(close, a + open.length)
    out += s.slice(i, a) + ' '
    if (b === -1) { i = s.length; break }      // sin cierre: se descarta el resto del bloque
    i = b + close.length
    if (close !== '-->') {                      // consumir el '>' de '</style>'
      const gt = lower.indexOf('>', i - 1)
      i = gt === -1 ? i : gt + 1
    }
  }
  return out + s.slice(i)
}

// Un nodo está oculto si su style lo esconde, o si lleva el atributo `hidden`.
// Todos los cuantificadores van acotados (atributos `{0,400}`, contenido
// `{0,6000}`) para que el coste sobre un HTML hostil quede acotado: sin
// techos, un documento de 200 KB lleno de nodos ocultos sin cerrar cuesta
// medio segundo de CPU en el único hilo del proceso.
const HIDDEN_STYLE = '(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden|font-size\\s*:\\s*0(?![.\\d])|max-height\\s*:\\s*0(?![.\\d])|opacity\\s*:\\s*0(?![.\\d])|mso-hide\\s*:\\s*all)'
const HIDDEN_NODE_RE = new RegExp(
  `<([a-z][a-z0-9]{0,9})\\b[^>]{0,400}?(?:style\\s*=\\s*["'][^"']{0,400}?${HIDDEN_STYLE}[^"']{0,400}?["']|\\shidden(?=[\\s>]))[^>]{0,400}?>[\\s\\S]{0,6000}?<\\/\\1\\s*>`,
  'gi'
)

/**
 * Strip HTML tags and collapse whitespace.
 *
 * Elimina además el contenido OCULTO por CSS. Un `<div style="display:none">`
 * con `RD$99,999.00` colocado antes del monto visible ganaba, porque todas las
 * regex de monto toman la primera coincidencia: el correo mostraba RD$150 y el
 * servicio registraba RD$99,999.
 */
function htmlToText(html) {
  if (!html) return ''
  // Techo de entrada. Las tres limpiezas de abajo usan `[\s\S]*?` con un
  // terminador literal: sobre un HTML de 900 KB (el techo del body JSON) con
  // muchos `<style` sin cerrar eso es cuadrático. Ningún correo bancario real
  // se acerca a este límite.
  let s = String(html).slice(0, MAX_HTML_CHARS)
  s = stripBlocks(s, '<!--', '-->')          // comentarios: contenido invisible
  s = stripBlocks(s, '<style', '</style')
  s = stripBlocks(s, '<script', '</script')

  // Nodos ocultos. Se repite un par de veces para alcanzar anidamientos simples.
  for (let i = 0; i < 3; i++) {
    const next = s.replace(HIDDEN_NODE_RE, ' ')
    if (next === s) break
    s = next
  }

  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')                    // </th> también: sin esto la fila
    .replace(/<\/(?:div|li|h[1-6])>/gi, '\n')             // de encabezados se pegaba a la primera de datos
    .replace(/<[^<>]*>/g, ' ')
    .replace(/&#?[a-z0-9]{1,10};/gi, m => decodeEntities(m))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim()
}

/**
 * Todas las representaciones del cuerpo, como candidatos independientes.
 *
 * NUNCA se elige por longitud. El viejo `bodyText` usaba `msg.text.length > 50`
 * y por eso un stub de "haga clic aquí para ver este mensaje en su navegador"
 * (más de 50 chars) descartaba el HTML que sí traía los datos. Aquí se
 * devuelven ambas partes y el esqueleto del template prueba cada una,
 * quedándose con la primera que produzca una extracción válida.
 *
 * @returns {string[]} candidatos no vacíos, deduplicados, truncados.
 */
function bodyVariants(msg) {
  if (!msg) return []
  const out = []
  const push = (v) => {
    if (!v) return
    const s = String(v).slice(0, MAX_BODY_CHARS).trim()
    if (!s) return
    if (out.some(o => o === s)) return
    out.push(s)
  }
  push(msg.text)
  push(htmlToText(msg.html || ''))
  return out
}

/** Get plain text body from a message. Concatena las partes; no elige por longitud. */
function bodyText(msg) {
  return bodyVariants(msg).join('\n')
}

/** Single-line collapsed body text — useful for regexes that span lines. */
function bodyOneLine(msg) {
  return oneLine(bodyText(msg))
}

/** Cada variante del cuerpo, colapsada a una línea y truncada. */
function bodyOneLineVariants(msg) {
  return bodyVariants(msg).map(oneLine).filter(Boolean)
}

function oneLine(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, MAX_BODY_CHARS)
}

// ─────────────────────────────────────────────────────────────────────────────
// Coincidencias sobre cabeceras
// ─────────────────────────────────────────────────────────────────────────────

/** Minúsculas sin acentos, para comparar texto español escrito de cualquier forma. */
function normalizeText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

/**
 * Subject substring or regex match, INSENSIBLE A ACENTOS.
 * `popular-consumo` comparaba contra el literal 'notificación de consumo', así
 * que un asunto escrito "Notificacion de Consumo" (sin tilde) no coincidía con
 * ningún template y el consumo se perdía en silencio.
 */
function subjectMatch(msg, needle) {
  const subject = (msg && msg.subject) || ''
  if (needle instanceof RegExp) {
    return needle.test(subject) || needle.test(normalizeText(subject))
  }
  return normalizeText(subject).includes(normalizeText(needle))
}

/**
 * ¿Viene este mensaje del banco indicado?
 *
 * ANTES: `(msg.from||'').toLowerCase().includes(needle)` sobre la cabecera
 * COMPLETA, display name incluido. `"scotiabank" <attacker@gmail.com>` daba
 * true en los ocho templates — el vector clásico de fraude por "pago falso".
 *
 * AHORA: se resuelve el banco por el dominio REAL de la dirección (banks.js,
 * sufijo anclado) y se compara contra el id canónico del banco pedido.
 *
 * @param {object} msg
 * @param {string} needle  id de banco o cualquier alias ('scotiabank',
 *                         'popularenlinea', 'notificaciones@banreservas'…)
 */
function fromMatch(msg, needle) {
  const bank = bankFromEmail((msg && msg.from) || '')
  if (!bank) return false
  const wanted = bankId(needle)
  if (!wanted) return false
  return bank.id === wanted
}

/** Entrada canónica del banco remitente (o null). */
function bankOf(msg) {
  return bankFromEmail((msg && msg.from) || '')
}

// ─────────────────────────────────────────────────────────────────────────────
// Dinero
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Delegado a `money.js`, la única implementación de parseo de dinero del repo.
 * La versión local decidía por la POSICIÓN del último separador y devolvía
 * 45.250 para "45,250" (una nómina de RD$45,250.00 entraba como 45 pesos).
 * Se mantiene exportada aquí porque varios templates la llamaban por nombre.
 * @returns {number|null}
 */
function parseMontoHelper(s) {
  return parseMonto(s)
}

/**
 * Moneda a partir de un fragmento de texto.
 *
 * Devuelve `null` cuando no hay token de moneda, en vez de asumir 'DOP'.
 * Asumir pesos ante un token no capturado contabilizaba una compra en dólares
 * a ~1/60 de su valor. Quien llama decide (y `buildTransaction` avisa).
 * @returns {'DOP'|'USD'|'EUR'|null}
 */
function detectMoneda(s) {
  if (!s) return null
  const t = String(s).toUpperCase()
  if (/USD|US\s*\$|U\$|D[OÓ]LAR/.test(t)) return 'USD'
  if (/EUR|€/.test(t)) return 'EUR'
  if (/DOP|RD\s*\$|\bRD\b|PESO/.test(t)) return 'DOP'
  return null
}

// ─────────────────────────────────────────────────────────────────────────────
// Fechas
// ─────────────────────────────────────────────────────────────────────────────

const MONTHS_ES = {
  ene: '01', enero: '01',
  feb: '02', febrero: '02',
  mar: '03', marzo: '03',
  abr: '04', abril: '04',
  may: '05', mayo: '05',
  jun: '06', junio: '06',
  jul: '07', julio: '07',
  ago: '08', agosto: '08',
  sep: '09', sept: '09', septiembre: '09', set: '09',
  oct: '10', octubre: '10',
  nov: '11', noviembre: '11',
  dic: '12', diciembre: '12',
}

/** Zona horaria del negocio. República Dominicana es AST (UTC−4) todo el año. */
const TZ = 'America/Santo_Domingo'

/** ¿Existe realmente esta fecha? (rechaza 31/02, 31/13, 99/99) */
function isRealDate(dd, mm, yyyy) {
  const d = Number(dd), m = Number(mm), y = Number(yyyy)
  if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(y)) return false
  if (m < 1 || m > 12) return false
  if (d < 1 || d > 31) return false
  if (y < 1990 || y > 2999) return false
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return d <= daysInMonth
}

function fechaShape(dd, mm, yyyy) {
  return {
    fecha:     `${dd}/${mm}/${yyyy}`,
    fecha_us:  `${mm}/${dd}/${yyyy}`,
    fecha_iso: `${yyyy}-${mm}-${dd}`,
  }
}

/**
 * Parse a Spanish-style date in any of:
 *   "12/04/2026"  "12-04-2026"  "12 de abril de 2026"  "12 abr 2026"
 * Returns { fecha:'DD/MM/YYYY', fecha_us:'MM/DD/YYYY', fecha_iso:'YYYY-MM-DD' } o null.
 *
 * Valida el rango y la existencia real: "31/13/2026" y "99/99/2026" pasaban
 * tal cual y se propagaban a la contabilidad como fechas válidas.
 */
function parseFechaEs(s) {
  if (!s) return null
  const str = normalizeText(s)
  let m

  // 12/04/2026 · 12-04-2026 · 12.04.2026
  m = str.match(/(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2,4})/)
  if (m) {
    const dd = m[1].padStart(2, '0')
    const mm = m[2].padStart(2, '0')
    let yyyy = m[3]
    if (yyyy.length === 2) yyyy = '20' + yyyy
    if (yyyy.length === 3) return null
    if (!isRealDate(dd, mm, yyyy)) return null
    return fechaShape(dd, mm, yyyy)
  }

  // 12 de abril de 2026 · 12 abr 2026 · 12 abril 2026
  m = str.match(/(\d{1,2})\s+(?:de\s+)?([a-z]{3,12})\.?\s+(?:de\s+)?(\d{4})/)
  if (m) {
    const dd  = m[1].padStart(2, '0')
    const key = m[2]
    const mm  = MONTHS_ES[key] || MONTHS_ES[key.slice(0, 3)]
    if (!mm) return null
    if (!isRealDate(dd, mm, m[3])) return null
    return fechaShape(dd, mm, m[3])
  }
  return null
}

/**
 * Fecha del correo, formateada SIEMPRE en la zona horaria dominicana.
 *
 * Antes usaba `getDate()`/`getMonth()`, que son locales al proceso: el
 * contenedor corre en UTC, así que una transacción de las 23:00 AST
 * ('2026-04-26T23:00:00-04:00') se registraba el 27/04. Cuatro de los ocho
 * templates dependen exclusivamente de `msg.date`, de modo que TODA la franja
 * de 20:00 a 23:59 AST —hora pico de tarjeta— caía en el día siguiente.
 * `Intl` con `timeZone` explícito no depende del TZ del proceso.
 */
const DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
})

function fechaFromDate(d) {
  if (!d) return null
  const dt = d instanceof Date ? d : new Date(d)
  if (isNaN(dt.getTime())) return null
  // en-CA con timeZone → 'YYYY-MM-DD'
  const iso = DATE_FMT.format(dt)
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  return fechaShape(m[3], m[2], m[1])
}

// ─────────────────────────────────────────────────────────────────────────────
// Varios
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Últimos 4 dígitos de una tarjeta/cuenta.
 * Los cuantificadores van acotados: `\*+\s*\*?\s*` era O(n²) sobre una corrida
 * larga de asteriscos sin dígitos detrás.
 */
function extractLast4(s) {
  if (!s) return null
  const str = String(s).slice(0, MAX_BODY_CHARS)
  const m = str.match(/(?:terminad[ao]|termina|final(?:izada)?)\s*(?:en|con)?\s*[*_]{0,12}\s*(\d{4})\b/i)
  if (m) return m[1]
  const m2 = str.match(/[*_]{2,12}\s*[-\s]?\s*(\d{4})\b/)
  if (m2) return m2[1]
  return null
}

/**
 * Guarda ÚNICA de transacción no efectuada, aplicada a los ocho templates.
 * Antes sólo dos de ocho verificaban estado y una transacción DECLINADA de
 * Scotiabank se registraba como gasto real.
 */
// Ojo con los acentos: el texto llega normalizado (sin tildes), y la raíz de
// "Anulación" es 'anulaci', no 'anulad' — escribir sólo 'anulad' dejaba pasar
// justo el caso que el campo `Estado:` de Banreservas emite en producción.
const DECLINED_RE = /declinad|rechazad|\brechazo\b|no\s+(?:fue\s+|ha\s+sido\s+)?(?:procesad|autorizad|aprobad|complet)|fallid|revertid|reversad|anulad|anulaci/i

/**
 * Dirección contable declarada por el propio cuerpo del correo.
 *
 * Existe porque `scotiabank-pago-instante` asumía SIEMPRE 'ingreso' (devolvía
 * `Math.abs` con `tipo:'ingreso'` sin exigir la palabra "recibido"), de modo
 * que un aviso de pago ENVIADO de RD$50,000 entraba como +50,000 con un
 * concepto que decía "recibido" — mientras el template hermano de Popular sí
 * exigía "enviada" y devolvía negativo. Dos bancos, criterios opuestos.
 *
 * Ante un cuerpo ambiguo (o mudo) devuelve null: quien llama debe NO emitir
 * transacción en vez de asumir una dirección.
 *
 * @returns {'credito'|'debito'|null}
 */
const CREDITO_RE = /ha\s+recibido\s+un\s+cr[eé]dito|recibi[oó]\s+un\s+cr[eé]dito|cr[eé]dito\s+a\s+su\s+cuenta|dep[oó]sito\s+a\s+su\s+cuenta|abono\s+a\s+su\s+cuenta|ha\s+recibido\s+un\s+pago|pago\s+al\s+instante\s+recibido/i
const DEBITO_RE  = /se\s+ha\s+realizado|se\s+realiz[oó]|ha\s+sido\s+enviad|fue\s+enviad|ha\s+enviado|transferencia\s+enviada|env[ií]o\s+de\s+un\s+pago|un\s+d[eé]bito|d[eé]bito\s+a\s+su\s+cuenta|debitad|cargo\s+a\s+su\s+cuenta|pago\s+al\s+instante\s+enviado/i

function flujoDelCuerpo(text) {
  if (!text) return null
  const t = String(text)
  const credito = CREDITO_RE.test(t)
  const debito  = DEBITO_RE.test(t)
  if (credito === debito) return null   // ni una ni otra, o ambas: ambiguo
  return credito ? 'credito' : 'debito'
}

function isDeclined(text) {
  if (!text) return false
  return DECLINED_RE.test(normalizeText(text))
}

/** Recorta y normaliza un texto libre a un campo publicable. */
function cleanField(s, max) {
  if (s == null) return null
  const v = String(s)
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[\s,;:.\-–—]+$/, '')
    .trim()
  if (!v) return null
  return v.slice(0, max || MAX_FIELD_CHARS)
}

// ─────────────────────────────────────────────────────────────────────────────
// Shape único de transacción
// ─────────────────────────────────────────────────────────────────────────────

/** Eje contable por defecto de cada `tipo`, cuando el template no lo determina. */
const TIPO_FLUJO = {
  ingreso: 'credito',
  gasto: 'debito',
  transferencia: 'debito',
  nomina: 'credito',
}

/** Todas las claves que emite una transacción, en orden. */
const TX_KEYS = [
  'kind', 'id_externo', 'fecha', 'fecha_us', 'fecha_iso', 'concepto', 'monto',
  'moneda', 'banco', 'banco_id', 'tarjeta_cuenta', 'tipo', 'flujo',
  'origen', 'destino', 'total', 'referencia', 'cuenta_destino',
]

/**
 * Clave de idempotencia derivada del contenido.
 * Sin ella un reintento de n8n (o dos entregas del mismo correo) duplicaba
 * la transacción: ningún template devolvía nada estable con que deduplicar.
 */
function idExterno(parts) {
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)
}

/**
 * Construye la transacción final. ÚNICO lugar del módulo donde se decide el
 * signo, se trunca el concepto y se fija el conjunto de claves.
 *
 * @returns {object|null}
 */
function buildTransaction(input, ctx) {
  const warn = (code, detail) => { if (ctx && typeof ctx.warn === 'function') ctx.warn(code, detail) }

  const monto = typeof input.monto === 'number' ? input.monto : parseMonto(input.monto)
  // `!monto` descartaba los RD$0.00 legítimos (reversos, ajustes, verificación
  // de tarjeta) y `isNaN(monto)` era redundante: NaN ya es falsy.
  if (!Number.isFinite(monto)) return null
  if (monto === 0) warn('ZERO_AMOUNT', 'El correo declara un monto de 0.00; se emite la transacción con monto 0.')

  const tipo = input.tipo || null
  const flujo = input.flujo || TIPO_FLUJO[tipo] || null
  if (flujo !== 'credito' && flujo !== 'debito') {
    warn('DIRECTION_UNDETERMINED', `No se pudo determinar si "${tipo}" es crédito o débito; no se emite transacción.`)
    return null
  }

  const fechas = input.fechas
  if (!fechas || !fechas.fecha_iso) return null

  let moneda = input.moneda || null
  if (!moneda) {
    moneda = 'DOP'
    warn('CURRENCY_ASSUMED_DOP', 'El correo no declara moneda; se asume DOP. Verificar si la operación pudo ser en USD.')
  }

  const banco    = input.banco || null
  const banco_id = input.banco_id || bankId(banco) || null
  const concepto = cleanField(input.concepto) || input.conceptoFallback || 'Transacción bancaria'
  const cuenta   = input.tarjeta_cuenta || null
  const ref      = input.referencia || null

  const signed = flujo === 'credito' ? Math.abs(monto) : -Math.abs(monto)

  const tx = {
    kind:           'transaction',
    id_externo:     idExterno([banco_id || '', fechas.fecha_iso, signed.toFixed(2), cuenta || '', ref || '', concepto]),
    fecha:          fechas.fecha,
    fecha_us:       fechas.fecha_us,
    fecha_iso:      fechas.fecha_iso,
    concepto,
    monto:          signed,
    moneda,
    banco,
    banco_id,
    tarjeta_cuenta: cuenta,
    tipo,
    flujo,
    origen:         cleanField(input.origen),
    destino:        cleanField(input.destino),
    total:          null,   // DEPRECADO: siempre null; se conserva por compatibilidad de clientes vivos.
    referencia:     ref,
    cuenta_destino: input.cuenta_destino || null,
  }

  // Garantiza el shape completo aunque alguien añada una clave arriba.
  const out = {}
  for (const k of TX_KEYS) out[k] = Object.prototype.hasOwnProperty.call(tx, k) ? tx[k] : null
  return out
}

/**
 * Fija el esqueleto de un template de correo.
 *
 * Un template declara SÓLO: identidad, prioridad, banco, las condiciones de
 * `detect` y una función `extract(t, msg, ctx)` que devuelve campos crudos.
 * El esqueleto se encarga de: verificar el banco por dominio real, probar cada
 * variante del cuerpo, aplicar la guarda de transacción declinada, y construir
 * el shape único. Los regex se quedan como código JS a propósito: varios
 * tienen fallbacks con lógica propia que en JSON/DSL serían ilegibles.
 *
 * spec:
 *   { id, banco, banco_id, priority, description,
 *     bank:        'scotiabank',              // id de banco exigido en el From
 *     subject:     [needle|RegExp, ...],      // TODOS deben coincidir
 *     subjectAny:  [needle|RegExp, ...],      // al menos UNO
 *     body:        [RegExp, ...],             // TODOS, sobre el cuerpo
 *     bodyAny:     [RegExp, ...],             // al menos UNO
 *     tipo, flujo,                        // por defecto de la transacción
 *     conceptoFallback,
 *     extract(t, msg, ctx) -> fields|null }
 */
function defineTemplate(spec) {
  const listOf = (v) => (v == null ? [] : Array.isArray(v) ? v : [v])
  const subjectAll = listOf(spec.subject)
  const subjectAny = listOf(spec.subjectAny)
  const bodyAll    = listOf(spec.body)
  const bodyAny    = listOf(spec.bodyAny)

  function detect(msg) {
    if (!msg) return false
    if (spec.bank && !fromMatch(msg, spec.bank)) return false
    if (subjectAll.length && !subjectAll.every(n => subjectMatch(msg, n))) return false
    if (subjectAny.length && !subjectAny.some(n => subjectMatch(msg, n))) return false
    if (bodyAll.length || bodyAny.length) {
      const variants = bodyOneLineVariants(msg)
      if (!variants.length) return false
      const hits = (re) => variants.some(v => re.test(v))
      if (bodyAll.length && !bodyAll.every(hits)) return false
      if (bodyAny.length && !bodyAny.some(hits)) return false
    }
    return true
  }

  function parse(msg, ctx) {
    const warn = (code, detail) => { if (ctx && typeof ctx.warn === 'function') ctx.warn(code, detail) }
    const variants = bodyOneLineVariants(msg)
    if (!variants.length) return null

    // Guarda única obligatoria: si CUALQUIER parte del correo (o el asunto)
    // dice que la transacción no se efectuó, no hay transacción.
    const all = [msg && msg.subject, ...variants].filter(Boolean).join(' ')
    if (isDeclined(all)) {
      warn('DECLINED', 'El correo indica una transacción declinada/rechazada/anulada; no se emite transacción.')
      return null
    }

    for (const t of variants) {
      let fields
      try {
        fields = spec.extract(t, msg, ctx)
      } catch (e) {
        warn('EXTRACT_ERROR', `${spec.id}: ${e.message}`)
        continue
      }
      if (!fields) continue

      const fechas = (fields.fecha && parseFechaEs(fields.fecha)) || fechaFromDate(msg && msg.date)
      if (!fechas) {
        warn('DATE_MISSING', `${spec.id}: el correo no trae fecha usable y msg.date no es válida.`)
        continue
      }

      const tx = buildTransaction({
        ...fields,
        fechas,
        tipo:             fields.tipo || spec.tipo || null,
        flujo:        fields.flujo || spec.flujo || null,
        banco:            spec.banco,
        banco_id:         spec.banco_id || bankId(spec.banco),
        conceptoFallback: fields.conceptoFallback || spec.conceptoFallback,
      }, ctx)
      if (tx) return tx
    }
    return null
  }

  return {
    id:          spec.id,
    banco:       spec.banco,
    banco_id:    spec.banco_id || bankId(spec.banco),
    priority:    spec.priority,
    description: spec.description || '',
    detect,
    parse,
  }
}

module.exports = {
  // HTML / cuerpo
  htmlToText,
  decodeEntities,
  bodyText,
  bodyOneLine,
  bodyVariants,
  bodyOneLineVariants,
  MAX_BODY_CHARS,
  MAX_HTML_CHARS,
  MAX_FIELD_CHARS,
  // Cabeceras
  subjectMatch,
  fromMatch,
  bankOf,
  fromDomain,
  normalizeText,
  // Dinero
  parseMonto: parseMontoHelper,
  detectMoneda,
  // Fechas
  parseFechaEs,
  fechaFromDate,
  isRealDate,
  TZ,
  // Varios
  extractLast4,
  cleanField,
  isDeclined,
  DECLINED_RE,
  flujoDelCuerpo,
  CREDITO_RE,
  DEBITO_RE,
  // Shape
  buildTransaction,
  defineTemplate,
  TX_KEYS,
}
