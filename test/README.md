# Pruebas — `mail-to-data`

Suite de regresión del servicio. Cada prueba marcada `REGRESIÓN:` corresponde a
un bug REAL que se corrigió en la auditoría; si alguien revierte
el arreglo, la prueba que lo nombra falla y dice cuál era el daño.

## Cómo se ejecuta

```bash
npm test          # node --test  (auto-descubre)
npm run test:watch
npm run test:cov  # --experimental-test-coverage
npm run check     # node --check sobre TODO el .js del repo
```

**Siempre `node --test` SIN argumentos.** `node --test test/` falla en Node 22
con `Cannot find module`; sin argumentos, el runner auto-descubre
recursivamente y funciona igual en 20 y en 22.

## Sin dependencias nuevas

El runner es `node:test` + `node:assert/strict`, nativos y estables desde Node
20. El repo tiene **cero** devDependencies y `xlsx` ya viene de un CDN fuera del
registry de npm: multiplicar la superficie de supply chain para poder escribir
`expect()` es mala compra en un servicio que procesa datos bancarios.

Tampoco hay `supertest`: `server.js` exporta `{ app }` tras un guard de
`require.main`, así que `app.listen(0)` + el `fetch` global bastan
(`test/helpers/app.js`).

## Ninguna prueba escribe en el repo

`PARSING_DATA_DIR=:memory:` da una base SQLite efímera por proceso. Los helpers
lo fijan **antes** de requerir nada del servicio, porque `db.js` resuelve su
ruta y corre `migrate()` en el nivel superior del módulo. Sin eso, cada prueba
de rutas escribiría en `data/parsing.db`, que puede contener estados de cuenta reales.

Las pruebas de migración necesitan un proceso por escenario (el módulo se
carga una sola vez): `test/helpers/tmpdb.js → loadDbIn()` lanza un `node` hijo
con `PARSING_DATA_DIR` apuntando a un directorio temporal.

## Fixtures: ni un dato de cliente, nunca

Este repo procesa documentos financieros, que son datos sensibles. **Ningún
PDF/CSV/XLS de cliente puede entrar a git, ni "temporalmente"**: el objeto queda
en el historial para siempre y sacarlo exige reescribir la historia de todo el
mundo. Todos los fixtures son **sintéticos**, escritos a mano desde el formato
que documenta el propio código (la cabecera JSDoc de cada parser y de cada
template de correo).

### Dónde vive cada cosa

| Sitio | Qué | Por qué |
|---|---|---|
| `test/fixtures/` | fixtures de **documento**: CSV, XML, texto de PDF | es donde aterrizaría un archivo real filtrado, así que es lo que audita el CI |
| `test/helpers/fixtures.js` | fixtures **estructurados**: mensajes de correo, matrices de Excel | son objetos, no documentos; el XLSX es binario y se **genera** en un directorio temporal en cada ejecución |

Nunca se commitea un binario. Los libros de Excel de las pruebas se construyen
con `XLSX.utils.aoa_to_sheet` en `os.tmpdir()` y se borran en un `after()`.

### Cabecera obligatoria

Todo archivo de `test/fixtures/` empieza declarándose:

```
# SINTÉTICO — ningún dato de cliente.
```

Con la sintaxis de comentario que tolere el formato (`#` en CSV y en texto,
`<!-- … -->` en XML, siempre **después** de la declaración `<?xml … ?>`). El job
`fixtures-guard` del CI comprueba que la marca esté en las primeras 15 líneas.

### La regla no obvia: sustituir SIEMPRE por cadenas de la MISMA LONGITUD

Si algún día alguien anonimiza texto real de un PDF, **la sustitución tiene que
conservar el número exacto de caracteres**.

Los fixtures de PDF son la salida de `pdftotext -layout`, donde las columnas se
sostienen sobre corridas de espacios, y los regex de transacción exigen
separaciones concretas (`\s{2,}`, `\s{3,}`, `^\s*(\d{2}[A-Z]{3})\s`). Acortar un
nombre desplaza todo lo que va a su derecha:

```
        28DIC   CR TRANSF. DE AAAAAAAA BBBBBB              RD$ 12,500.00 +
        28DIC   CR TRANSF. DE X                            RD$ 12,500.00 +   ← acortado
                                        ↑ la columna se movió: el fixture ya
                                          no representa el documento real
```

Un fixture con las columnas movidas sigue pasando las pruebas por casualidad
—o deja de pasarlas por el motivo equivocado— y en ambos casos deja de proteger
nada. Rellena con letras repetidas hasta igualar la longitud original
(`AAAAAAAA`, `DDDDDD`), nunca con un nombre más corto.

Lo mismo vale para los números: `test/fixtures/scotiabank-ahorro-layout.txt` usa
`123456789` porque el parser exige `\d{9,}` tras "Número de cuenta:"; un número
más corto haría que el fixture no represente el documento.

### Qué prohíbe el CI dentro de `test/fixtures/`

El job `fixtures-guard` falla si:

- hay un `*.pdf` / `*.xls*` / `*.csv` **rastreado fuera** de `test/fixtures/`;
- hay un archivo **binario** dentro de `test/fixtures/` (no se puede revisar);
- a un fixture le falta la cabecera `SINTÉTICO`;
- aparece una **dirección de correo** en `test/fixtures/`;
- aparece una corrida de **9 o más dígitos** que no sea patentemente sintética
  (todos los dígitos iguales, o secuenciales) ni esté en la lista explícita del
  propio job. Añadir un identificador largo a un fixture pasa a ser una decisión
  consciente;
- la SQLite de auditoría (`*.db`, `data/`) está rastreada.

## Los helpers son también "archivos de prueba"

`node --test` trata **todo** `.js` bajo un directorio `test/` como archivo de
prueba, así que `test/helpers/*.js` se ejecuta tal cual (y aparece en la salida
con cero pruebas). Consecuencia práctica: **un helper no puede tener efectos
secundarios al cargarse**, más allá de fijar `PARSING_DATA_DIR` antes de que
nada del servicio se requiera. Nada de abrir bases, escuchar puertos ni leer
archivos en el nivel superior: todo va dentro de una función.

## Estructura

```
test/
├── README.md
├── fixtures/                     fixtures de documento (texto, sintéticos)
├── helpers/
│   ├── app.js                    app.listen(0) + fetch; fija PARSING_DATA_DIR=:memory:
│   ├── tmpdb.js                  bases SQLite desechables y `node` hijo por escenario
│   └── fixtures.js               correos y libros de Excel sintéticos
├── unit/{money,banks,file-types,schemas}.test.js
├── parsers/{popular-csv,ecf-xml,scotiabank-ahorro,banreservas-xls}.test.js
├── email/{spoofing,redos,templates,dates}.test.js
├── db/migrations.test.js
├── pipeline/templates-valid.test.js
└── routes/{health,auth,pipeline,email-transaction}.test.js
```

## Añadir una prueba de regresión

1. Nómbrala citando el bug: `REGRESIÓN: <qué debe pasar> (<qué pasaba antes y a
   quién le costaba dinero>)`.
2. Debe **fallar** si se revierte el arreglo. Si no, no es una prueba de
   regresión: es una prueba de que el código hace lo que hace.
3. Si necesitas un documento nuevo, escríbelo a mano en `test/fixtures/` con la
   cabecera obligatoria y la regla de longitud fija. Nunca copies uno real, ni
   siquiera "para ver si funciona".
