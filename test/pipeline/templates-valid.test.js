'use strict'
/**
 * templates/*.json ↔ ENGINES de pipeline.js — prueba de COHERENCIA.
 *
 * Un typo en `parser.engine` no rompe nada al arrancar: `detectTemplate()` hace
 * `if (!engine?.detect) continue`, así que el template simplemente deja de
 * existir en silencio y el archivo del cliente cae en "No template matched".
 * Hoy eso sólo se descubre en producción, con un archivo real delante.
 */

// pipeline.js → parsers → db en algunas rutas: base efímera por proceso.
process.env.PARSING_DATA_DIR = ':memory:'

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs   = require('fs')
const path = require('path')

const { ENGINES, loadTemplates } = require('../../pipeline')
const { STATEMENT_EXTENSIONS } = require('../../file-types')
const { BANK_IDS, SUPPORTED_BANK_IDS } = require('../../banks')

const TEMPLATES_DIR = path.join(__dirname, '..', '..', 'templates')
const FILES = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.json'))
const TEMPLATES = loadTemplates()

describe('templates/*.json — sintaxis y campos obligatorios', () => {
  test('hay al menos un template y todos son JSON válido', () => {
    assert.ok(FILES.length > 0)
    for (const f of FILES) {
      assert.doesNotThrow(
        () => JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, f), 'utf8')),
        `templates/${f} no es JSON válido`,
      )
    }
  })

  test('todo template declara id, name, fileTypes y parser.engine', () => {
    for (const t of TEMPLATES) {
      assert.ok(t.id,   `${t._file}: falta id`)
      assert.ok(t.name, `${t._file}: falta name`)
      assert.ok(Array.isArray(t.fileTypes) && t.fileTypes.length, `${t._file}: falta fileTypes`)
      assert.ok(t.parser?.engine, `${t._file}: falta parser.engine`)
    }
  })

  test('los ids son únicos (un duplicado hace inalcanzable a uno de los dos)', () => {
    const ids = TEMPLATES.map(t => t.id)
    assert.equal(new Set(ids).size, ids.length, `ids duplicados: ${ids.join(', ')}`)
  })
})

describe('templates/*.json ↔ ENGINES — coherencia', () => {
  test('REGRESIÓN: todo `parser.engine` declarado existe en el registro ENGINES (un typo hoy sólo se descubre en producción)', () => {
    const conocidos = Object.keys(ENGINES)
    for (const t of TEMPLATES) {
      assert.ok(
        conocidos.includes(t.parser.engine),
        `templates/${t._file} declara engine "${t.parser.engine}", que no está en ENGINES [${conocidos.join(', ')}]`,
      )
    }
  })

  test('todo engine del registro expone detect() y run()', () => {
    for (const [name, engine] of Object.entries(ENGINES)) {
      assert.equal(typeof engine.detect, 'function', `${name}.detect no es una función`)
      assert.equal(typeof engine.run, 'function', `${name}.run no es una función`)
    }
  })

  /**
   * `csv-generic` es un punto de extensión declarado en la cabecera de
   * pipeline.js ("para layouts CSV simples, usa engine csv-generic y describe
   * las columnas en el JSON"), no código muerto. Está exento a propósito, y la
   * exención está aquí para que añadir OTRO engine sin template sí falle.
   */
  const ENGINES_SIN_TEMPLATE_PERMITIDOS = ['csv-generic']

  test('todo engine del registro lo usa un template, salvo los puntos de extensión declarados', () => {
    const usados = new Set(TEMPLATES.map(t => t.parser.engine))
    for (const name of Object.keys(ENGINES)) {
      if (ENGINES_SIN_TEMPLATE_PERMITIDOS.includes(name)) continue
      assert.ok(usados.has(name), `el engine "${name}" no lo referencia ningún template`)
    }
  })

  /**
   * ── BUG DE PRODUCCIÓN ENCONTRADO, NO ARREGLADO ──────────────────────────
   * `pipeline.js:270-273` conserva un OCTAVO `parseMonto` privado:
   *
   *     function _money(s) {
   *       if (!s) return null
   *       return parseFloat(String(s).replace(/,/g, '').replace(/[^0-9.\-]/g, ''))
   *     }
   *
   * Es exactamente la implementación que money.js vino a eliminar, con sus
   * mismos tres fallos:
   *   · "1.234,56"   → 1.23456   (convención europea dividida por 1000)
   *   · "(1,234.56)" → +1234.56  (pierde el negativo del paréntesis contable:
   *                               un DÉBITO entra como ingreso)
   *   · "12.34xyz"   → 12.34     (acepta basura en vez de devolver null)
   *
   * Lo usa `_parseGenericCsv()` (pipeline.js:252-256), o sea el engine
   * `csv-generic`. Hoy es INALCANZABLE porque ningún template lo declara, así
   * que no hay dato corrupto en producción — pero se activa el día que alguien
   * añada un template `csv-generic`, que es justo el camino que la cabecera de
   * pipeline.js recomienda como "sin JS".
   *
   * Arreglo: `_money` debe delegar en `parseMonto` de money.js.
   * La prueba queda en skip porque describe el comportamiento CORRECTO, que hoy
   * no se cumple; al arreglar `_money`, quitar el skip y pasa.
   */
  test('el engine csv-generic parsea dinero con money.js, no con parseFloat', () => {
    const { parseMonto } = require('../../money')
    const tmpl = {
      id: 'prueba-csv-generic', banco: 'popular', moneda: 'DOP', fileTypes: ['csv'],
      parser: { engine: 'csv-generic', skipRows: 1, columns: { fecha: 0, concepto: 1, monto: 2 } },
      detect: { contentContains: ['Fecha'] },
    }
    const csv = 'Fecha,Concepto,Monto\n01/01/2026,COMPRA EUROPEA,"1.234,56"\n02/01/2026,DEVOLUCION,"(1,234.56)"\n'
    const { rows } = ENGINES['csv-generic'].run({ content: csv, fileName: 'x.csv' }, tmpl)

    assert.equal(rows[0].monto, parseMonto('1.234,56'), 'hoy devuelve 1.23456 en vez de 1234.56')
    assert.equal(rows[1].monto, parseMonto('(1,234.56)'), 'hoy devuelve +1234.56: un débito contabilizado como ingreso')
  })
})

describe('templates/*.json — banco, tipos de archivo y prioridad', () => {
  test('el `banco` de todo template es un id canónico de banks.js', () => {
    for (const t of TEMPLATES) {
      assert.ok(
        t.banco === null || BANK_IDS.includes(t.banco),
        `templates/${t._file} declara banco "${t.banco}", que no es un id canónico`,
      )
    }
  })

  test('todo banco con template es un banco SOPORTADO', () => {
    for (const t of TEMPLATES) {
      if (!t.banco) continue
      assert.ok(
        SUPPORTED_BANK_IDS.includes(t.banco),
        `templates/${t._file} declara "${t.banco}", que banks.js marca sin parser`,
      )
    }
  })

  test('los fileTypes declarados son extensiones de estado de cuenta reconocidas', () => {
    for (const t of TEMPLATES) {
      for (const ext of t.fileTypes) {
        assert.ok(
          STATEMENT_EXTENSIONS.includes(ext),
          `templates/${t._file} declara fileType "${ext}", que /pipeline no acepta`,
        )
      }
    }
  })

  test('la prioridad es un número: gobierna el orden de detección', () => {
    for (const t of TEMPLATES) {
      assert.equal(typeof t.priority, 'number', `${t._file}: priority no es un número`)
    }
  })

  test('loadTemplates() devuelve la lista ordenada por prioridad DESC', () => {
    const prioridades = TEMPLATES.map(t => t.priority)
    assert.deepEqual(prioridades, [...prioridades].sort((a, b) => b - a))
  })

  test('dos templates del MISMO formato no comparten prioridad (el desempate sería arbitrario)', () => {
    const porFormato = new Map()
    for (const t of TEMPLATES) {
      const clave = `${t.parser.engine}|${t.parser.variant || ''}|${t.fileTypes.join(',')}`
      porFormato.set(clave, (porFormato.get(clave) || []).concat(t))
    }
    for (const [clave, grupo] of porFormato) {
      const prioridades = grupo.map(t => t.priority)
      assert.equal(
        new Set(prioridades).size, prioridades.length,
        `prioridad empatada en ${clave}: ${grupo.map(t => `${t.id}(${t.priority})`).join(', ')}`,
      )
    }
  })
})
