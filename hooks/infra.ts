// Go to definition and usages for infra files: Terraform references, Helm values and named templates, GitHub workflow references.

import type { DefIO, Loc, Resolution, Token } from './definition'

export type InfraKind = 'tf' | 'helm' | 'workflow'

export function infraKind(file: string): InfraKind | null {
  if (/\.(tf|tfvars|hcl)$/.test(file)) return 'tf'
  if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)action\.ya?ml$/.test(file)) return 'workflow'
  if (/(^|\/)templates\/.+\.(ya?ml|tpl|txt)$|(^|\/)values[^/]*\.ya?ml$|(^|\/)values\/[^/]+\.ya?ml$|(^|\/)Chart\.ya?ml$/.test(file)) return 'helm'
  return null
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const esc = (s: string) => s.replace(/[$.*+?^()[\]{}|\\]/g, '\\$&')
const linesOf = (text: string) => text.split('\n')

/** The dotted reference (`var.x`, `.Values.a.b`, `steps.id.outputs`) the column sits in, cut after the clicked segment. */
function referenceAt(line: string, col: number): string {
  const at = col - 1
  let start = at
  let end = at
  while (start > 0 && /[\w.-]/.test(line[start - 1] ?? '')) start--
  while (end < line.length && /[\w-]/.test(line[end] ?? '')) end++
  return line.slice(start, end).replace(/^\.+/, '.')
}

/** The quoted string the column sits in, without its quotes; '' outside one. */
function quotedAt(line: string, col: number): string {
  for (const m of line.matchAll(/"([^"]*)"/g)) {
    const from = (m.index ?? 0) + 1
    if (col - 1 >= from && col - 1 < from + (m[1]?.length ?? 0)) return m[1] ?? ''
  }
  return ''
}

// --- YAML by indentation -------------------------------------------------------

const KEY = /^(\s*)(?:-\s+)?([\w.$-]+)\s*:(?:\s|$)/
const indentOf = (line: string) => {
  const m = KEY.exec(line)
  if (!m) return -1
  // A key after a list dash is indented past the dash.
  return line.indexOf(m[2] ?? '')
}

/** The keys from the root down to the key on line `index` (0-based); [] when that line holds no key. */
export function yamlPath(lines: string[], index: number): string[] {
  const own = KEY.exec(lines[index] ?? '')
  if (!own) return []
  const path = [own[2] ?? '']
  let indent = indentOf(lines[index] ?? '')
  for (let i = index - 1; i >= 0 && indent > 0; i--) {
    const l = lines[i] ?? ''
    if (!l.trim() || /^\s*#/.test(l)) continue
    const k = indentOf(l)
    if (k >= 0 && k < indent) {
      path.unshift(KEY.exec(l)?.[2] ?? '')
      indent = k
    }
  }
  return path
}

/** The 1-based line of the key at `path`, 0 when the file has none. */
export function yamlFind(text: string, path: string[]): number {
  const lines = linesOf(text)
  const last = path[path.length - 1]
  for (let i = 0; i < lines.length; i++) {
    if (KEY.exec(lines[i] ?? '')?.[2] !== last) continue
    if (yamlPath(lines, i).join('.') === path.join('.')) return i + 1
  }
  return 0
}

// --- lookups ----------------------------------------------------------------------

type Ctx = { io: DefIO; repo: string }
const abs = (c: Ctx, rel: string) => `${c.repo}/${rel}`
const read = (c: Ctx, rel: string) => c.io.read(abs(c, rel)).catch(() => '')
const at = (c: Ctx, rel: string, line: number, text: string): Loc => ({ path: abs(c, rel), line, text: (linesOf(text)[line - 1] ?? '').trim() })

/** The first line matching `re` in any of `files`, in order. */
async function firstIn(c: Ctx, files: string[], re: RegExp): Promise<Loc[]> {
  const out: Loc[] = []
  for (const f of files) {
    const text = await read(c, f)
    const i = linesOf(text).findIndex(l => re.test(l))
    if (i >= 0) out.push(at(c, f, i + 1, text))
  }
  return out
}

const tfFilesNear = async (c: Ctx, file: string) => (await c.io.files(c.repo)).filter(f => dirOf(f) === dirOf(file) && /\.tf$/.test(f))

/** `name = …` directly inside a `locals { }` block. */
function localLine(text: string, name: string): number {
  let depth = 0
  let inLocals = false
  const lines = linesOf(text)
  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] ?? '').replace(/#.*$|\/\/.*$/, '')
    if (depth === 0 && /^\s*locals\s*\{/.test(l)) inLocals = true
    if (inLocals && depth === 1 && new RegExp(`^\\s*${esc(name)}\\s*=`).test(l)) return i + 1
    depth += (l.match(/[{[(]/g)?.length ?? 0) - (l.match(/[}\])]/g)?.length ?? 0)
    if (depth <= 0) inLocals = false
  }
  return 0
}

async function tfDefinition(c: Ctx, file: string, line: string, col: number): Promise<Resolution | null> {
  const ref = referenceAt(line, col).split('.')
  const files = await tfFilesNear(c, file)
  const [head = '', a = '', b = ''] = ref
  let found: Loc[] = []
  if (head === 'var' && a) found = await firstIn(c, files, new RegExp(`^\\s*variable\\s+"${esc(a)}"`))
  else if (head === 'module' && a) found = await firstIn(c, files, new RegExp(`^\\s*module\\s+"${esc(a)}"`))
  else if (head === 'data' && a && b) found = await firstIn(c, files, new RegExp(`^\\s*data\\s+"${esc(a)}"\\s+"${esc(b)}"`))
  else if (head === 'local' && a) {
    for (const f of files) {
      const text = await read(c, f)
      const n = localLine(text, a)
      if (n) found.push(at(c, f, n, text))
    }
  } else if (head.includes('_') && a) found = await firstIn(c, files, new RegExp(`^\\s*resource\\s+"${esc(head)}"\\s+"${esc(a)}"`))
  else {
    // `source = "./modules/x"`: the module's folder, at its first .tf file.
    const src = /^\s*source\s*=\s*"(\.{1,2}\/[^"]+)"/.exec(line)?.[1]
    if (src) {
      const dir = normalize(`${dirOf(file)}/${src}`)
      const first = (await c.io.files(c.repo)).filter(f => dirOf(f) === dir && /\.tf$/.test(f)).sort((x, y) => Number(!/main\.tf$/.test(x)) - Number(!/main\.tf$/.test(y)))[0]
      if (first) found = [{ path: abs(c, first), line: 1, text: '' }]
    }
  }
  return found.length ? { found, via: 'Terraform' } : null
}

function normalize(path: string) {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') out.pop()
    else if (part && part !== '.') out.push(part)
  }
  return out.join('/')
}

/** The chart folder holding `file`: the nearest folder above it with a Chart.yaml; '' when none. */
async function chartOf(c: Ctx, file: string): Promise<string> {
  for (let d = dirOf(file); ; d = dirOf(d)) {
    if (await c.io.exists(abs(c, `${d ? `${d}/` : ''}Chart.yaml`))) return d
    if (!d) return ''
  }
}

/** values.yaml first, then each environment's values file, as they sit in the chart. */
async function valuesFiles(c: Ctx, chart: string): Promise<string[]> {
  const prefix = chart ? `${chart}/` : ''
  const all = (await c.io.files(c.repo)).filter(f => f.startsWith(prefix) && /^(values[^/]*|values\/[^/]+)\.ya?ml$/.test(f.slice(prefix.length)))
  return all.sort((x, y) => Number(!/\/?values\.ya?ml$/.test(x)) - Number(!/\/?values\.ya?ml$/.test(y)) || x.localeCompare(y))
}

async function helmDefinition(c: Ctx, file: string, line: string, col: number): Promise<Resolution | null> {
  const chart = await chartOf(c, file)
  const ref = referenceAt(line, col)
  const values = /^\.?Values\.(.+)$/.exec(ref.replace(/^\$/, ''))?.[1]
  if (values) {
    const path = values.split('.')
    const found: Loc[] = []
    for (const f of await valuesFiles(c, chart)) {
      const text = await read(c, f)
      const n = yamlFind(text, path)
      if (n) found.push(at(c, f, n, text))
    }
    return found.length ? { found, via: 'Helm values' } : null
  }
  const named = /\b(?:include|template)\s+"([^"]+)"/.exec(line)?.[1]
  if (named && quotedAt(line, col) === named) {
    const templates = (await c.io.files(c.repo)).filter(f => f.startsWith(chart ? `${chart}/templates/` : 'templates/'))
    const found = await firstIn(c, templates, new RegExp(`define\\s+"${esc(named)}"`))
    return found.length ? { found, via: 'Helm template' } : null
  }
  return null
}

async function workflowDefinition(c: Ctx, file: string, line: string, col: number): Promise<Resolution | null> {
  const text = await read(c, file)
  const lines = linesOf(text)
  const ref = referenceAt(line, col).split('.')
  const clicked = /[\w-]+$/.exec(referenceAt(line, col))?.[0] ?? ''
  const keyUnder = (parent: string, key: string) => {
    const i = lines.findIndex((l, n) => KEY.exec(l)?.[2] === key && yamlPath(lines, n).slice(-2, -1)[0] === parent)
    return i >= 0 ? [at(c, file, i + 1, text)] : []
  }
  let found: Loc[] = []
  const after = (word: string) => ref[ref.indexOf(word) + 1] ?? ''
  if (ref.includes('inputs') && after('inputs') === clicked) found = keyUnder('inputs', clicked)
  else if (ref.includes('needs') && after('needs') === clicked) found = keyUnder('jobs', clicked)
  else if (ref.includes('steps') && after('steps') === clicked) {
    const i = lines.findIndex(l => new RegExp(`^\\s*(?:-\\s+)?id:\\s*['"]?${esc(clicked)}['"]?\\s*$`).test(l))
    if (i >= 0) found = [at(c, file, i + 1, text)]
  } else if (ref.includes('env') && after('env') === clicked) found = keyUnder('env', clicked)
  else if (/^\s*(?:-\s+)?needs:/.test(line)) found = keyUnder('jobs', clicked)
  else {
    const uses = /^\s*(?:-\s+)?uses:\s*['"]?(\.\/[^'"\s@]+)/.exec(line)?.[1]
    if (uses) {
      const target = normalize(uses)
      const candidates = /\.ya?ml$/.test(target) ? [target] : [`${target}/action.yml`, `${target}/action.yaml`]
      for (const f of candidates) if (await c.io.exists(abs(c, f))) found = [{ path: abs(c, f), line: 1, text: '' }]
    }
  }
  return found.length ? { found, via: 'workflow' } : null
}

/** Where the reference at `col` is defined, or null when the line holds none this knows. */
export async function resolveInfra(io: DefIO, repo: string, file: string, line: string, col: number): Promise<Resolution | null> {
  const c = { io, repo }
  const kind = infraKind(file)
  if (kind === 'tf') return tfDefinition(c, file, line, col)
  if (kind === 'helm') return helmDefinition(c, file, line, col)
  if (kind === 'workflow') return workflowDefinition(c, file, line, col)
  return null
}

// --- declarations and their usages -------------------------------------------------

/** What the line declares, as the reference that uses it and where to look: null when it declares nothing this knows. */
async function declarationOn(c: Ctx, file: string, lineNo: number): Promise<{ uses: RegExp; files: string[] } | null> {
  const kind = infraKind(file)
  const text = await read(c, file)
  const lines = linesOf(text)
  const line = lines[lineNo - 1] ?? ''
  if (kind === 'tf') {
    const files = await tfFilesNear(c, file)
    let m = /^\s*variable\s+"([^"]+)"/.exec(line)
    if (m) return { uses: new RegExp(`\\bvar\\.${esc(m[1] ?? '')}\\b`), files }
    m = /^\s*module\s+"([^"]+)"/.exec(line)
    if (m) return { uses: new RegExp(`\\bmodule\\.${esc(m[1] ?? '')}\\b`), files }
    m = /^\s*resource\s+"([^"]+)"\s+"([^"]+)"/.exec(line)
    if (m) return { uses: new RegExp(`(?<![\\w.])${esc(m[1] ?? '')}\\.${esc(m[2] ?? '')}\\b`), files }
    m = /^\s*data\s+"([^"]+)"\s+"([^"]+)"/.exec(line)
    if (m) return { uses: new RegExp(`\\bdata\\.${esc(m[1] ?? '')}\\.${esc(m[2] ?? '')}\\b`), files }
    const local = /^\s*([\w-]+)\s*=/.exec(line)?.[1]
    if (local && localLine(text, local) === lineNo) return { uses: new RegExp(`\\blocal\\.${esc(local)}\\b`), files }
    return null
  }
  if (kind === 'helm') {
    const chart = await chartOf(c, file)
    const templates = (await c.io.files(c.repo)).filter(f => f.startsWith(chart ? `${chart}/templates/` : 'templates/'))
    const define = /define\s+"([^"]+)"/.exec(line)?.[1]
    if (define) return { uses: new RegExp(`(?:include|template)\\s+"${esc(define)}"`), files: templates }
    if ((await valuesFiles(c, chart)).includes(file)) {
      const path = yamlPath(lines, lineNo - 1)
      if (path.length) return { uses: new RegExp(`\\.Values\\.${path.map(esc).join('\\.')}(?![\\w-])`), files: templates }
    }
    return null
  }
  if (kind === 'workflow') {
    const path = yamlPath(lines, lineNo - 1)
    const key = path[path.length - 1] ?? ''
    const parent = path[path.length - 2] ?? ''
    if (parent === 'inputs') return { uses: new RegExp(`\\binputs\\.${esc(key)}\\b`), files: [file] }
    if (parent === 'jobs' && path.length === 2) return { uses: new RegExp(`\\bneeds(?:\\.${esc(key)}\\b|:.*\\b${esc(key)}\\b)`), files: [file] }
    const id = /^\s*(?:-\s+)?id:\s*['"]?([\w-]+)/.exec(line)?.[1]
    if (id) return { uses: new RegExp(`\\bsteps\\.${esc(id)}\\b`), files: [file] }
    if (parent === 'env') return { uses: new RegExp(`\\benv\\.${esc(key)}\\b`), files: [file] }
  }
  return null
}

/** The 1-based column span of the name line `lineNo` declares (a quoted name or a key), or null when it declares nothing this knows. */
export async function infraDeclaredSpan(io: DefIO, repo: string, file: string, lineNo: number, line: string): Promise<[number, number] | null> {
  if (!(await declarationOn({ io, repo }, file, lineNo).catch(() => null))) return null
  const quoted = [...line.matchAll(/"([^"]+)"/g)]
  const lastQuoted = quoted[quoted.length - 1]
  if (/^\s*(variable|module|resource|data)\s+"|define\s+"/.test(line) && lastQuoted) {
    const from = (lastQuoted.index ?? 0) + 2
    return [from, from + (lastQuoted[1]?.length ?? 0) - 1]
  }
  const id = /^(\s*(?:-\s+)?id:\s*['"]?)([\w-]+)/.exec(line)
  if (id) return [(id[1]?.length ?? 0) + 1, (id[1]?.length ?? 0) + (id[2]?.length ?? 0)]
  const key = /^(\s*(?:-\s+)?)([\w.$-]+)\s*[:=]/.exec(line)
  return key ? [(key[1]?.length ?? 0) + 1, (key[1]?.length ?? 0) + (key[2]?.length ?? 0)] : null
}

/** The uses of what line `lineNo` declares; null when it declares nothing this knows. */
export async function infraUsages(io: DefIO, repo: string, file: string, lineNo: number): Promise<Loc[] | null> {
  const c = { io, repo }
  const decl = await declarationOn(c, file, lineNo).catch(() => null)
  if (!decl) return null
  const out: Loc[] = []
  for (const f of decl.files) {
    const text = await read(c, f)
    linesOf(text).forEach((l, i) => {
      if (decl.uses.test(l) && !(f === file && i + 1 === lineNo)) out.push(at(c, f, i + 1, text))
    })
  }
  return out
}

// --- colours ----------------------------------------------------------------------

type Run = Token
const HELM_WORDS = new Set('if else end range with define template block include and or not eq ne lt gt le ge len index print printf'.split(' '))
const TF_BLOCKS = /^(\s*)(resource|data|variable|output|module|locals|provider|terraform|backend|required_providers|dynamic|lifecycle|content|moved|import|check)\b/
const TF_ROOTS = new Set('var local module data each count path self terraform github inputs env secrets vars steps needs matrix jobs runner strategy job'.split(' '))

function pushRun(out: Run[], text: string, kind: Run['kind']) {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.kind === kind) last.text += text
  else out.push({ text, kind })
}

/** An expression inside `{{ }}`, `${{ }}` or `${ }`, or a Terraform value. */
function expression(out: Run[], text: string, isHelm: boolean) {
  for (const m of text.matchAll(/("(?:\\.|[^"\\])*"|'[^']*')|(\$?\.?[A-Za-z_][\w-]*)|(\d+(?:\.\d+)?)|([\s\S])/g)) {
    const [all, str, word, num] = m
    if (str) pushRun(out, all, 'string')
    else if (num) pushRun(out, all, 'number')
    else if (word) {
      const bare = word.replace(/^\$?\./, '')
      const lead = word.slice(0, word.length - bare.length)
      pushRun(out, lead, 'plain')
      const after = text.slice((m.index ?? 0) + all.length)
      pushRun(
        out,
        bare,
        ['true', 'false', 'null', 'nil'].includes(bare) ? 'keyword'
        : isHelm && HELM_WORDS.has(bare) ? 'keyword'
        : !isHelm && TF_ROOTS.has(bare) && after.startsWith('.') ? 'keyword'
        : /^\s*\(/.test(after) || (isHelm && /^[a-z]/.test(bare) && !lead && !/^\s*\./.test(after) && /\|\s*$|^\s*$/.test(text.slice(0, m.index ?? 0).slice(-3))) ? 'function'
        : lead || text[(m.index ?? 0) - 1] === '.' ? (/^[A-Z]/.test(bare) ? 'type' : 'property')
        : 'plain',
      )
    } else pushRun(out, all, 'plain')
  }
}

/** Colour runs for a YAML (Helm, workflow) or Terraform line: keys, block words, comments, and the templates inside strings. */
export function tokenizeInfra(line: string, kind: InfraKind): Token[] {
  const out: Run[] = []
  if (kind === 'tf') {
    if (/^\s*(#|\/\/)/.test(line)) return [{ text: line, kind: 'comment' }]
    let rest = line
    const block = TF_BLOCKS.exec(rest)
    const attr = block ? null : /^(\s*)([\w-]+)(\s*=)(?!=)/.exec(rest)
    if (block) {
      pushRun(out, block[1] ?? '', 'plain')
      pushRun(out, block[2] ?? '', 'keyword')
      rest = rest.slice(block[0].length)
    } else if (attr) {
      pushRun(out, attr[1] ?? '', 'plain')
      pushRun(out, attr[2] ?? '', 'property')
      pushRun(out, attr[3] ?? '', 'plain')
      rest = rest.slice(attr[0].length)
    }
    // Strings, with their `${ }` interpolations coloured as code; a comment ends the line.
    for (const m of rest.matchAll(/("(?:\\.|[^"\\])*"?)|(\s(?:#|\/\/).*$)|([^"]+?(?=\s(?:#|\/\/)|"|$))/g)) {
      const [, str, comment, code] = m
      if (comment) pushRun(out, comment, 'comment')
      else if (code) expression(out, code, false)
      else if (str) {
        let last = 0
        for (const t of str.matchAll(/\$\{([^}]*)\}/g)) {
          pushRun(out, str.slice(last, t.index), 'string')
          pushRun(out, '${', 'keyword')
          expression(out, t[1] ?? '', false)
          pushRun(out, '}', 'keyword')
          last = (t.index ?? 0) + t[0].length
        }
        pushRun(out, str.slice(last), 'string')
      }
    }
    return out
  }
  if (/^\s*#/.test(line)) return [{ text: line, kind: 'comment' }]
  const isHelm = kind === 'helm'
  let inQuote = ''
  let first = true
  let last = 0
  const plainPart = (text: string) => {
    let s = text
    if (first) {
      first = false
      const key = /^(\s*(?:-\s+)?)([\w.$/-]+)(\s*:)(?=\s|$)/.exec(s)
      if (key) {
        pushRun(out, key[1] ?? '', 'plain')
        pushRun(out, key[2] ?? '', 'property')
        pushRun(out, key[3] ?? '', 'plain')
        s = s.slice(key[0].length)
      }
    }
    for (let i = 0; i < s.length; i++) {
      const ch = s[i] ?? ''
      if (inQuote) {
        pushRun(out, ch, 'string')
        if (ch === inQuote) inQuote = ''
      } else if (ch === '#' && (i === 0 ? /\s$/.test(out.map(r => r.text).join('')) || !out.length : /\s/.test(s[i - 1] ?? ''))) {
        pushRun(out, s.slice(i), 'comment')
        return true
      } else if (ch === '"' || ch === "'") {
        inQuote = ch
        pushRun(out, ch, 'string')
      } else {
        const word = /^(?:true|false|null|yes|no|~)(?![\w-])|^-?\d+(?:\.\d+)?(?![\w.-])/.exec(s.slice(i))?.[0]
        if (word && !/[\w-]/.test(s[i - 1] ?? '')) {
          pushRun(out, word, /\d/.test(word) ? 'number' : 'keyword')
          i += word.length - 1
        } else pushRun(out, ch, 'plain')
      }
    }
    return false
  }
  for (const t of line.matchAll(/\$?\{\{-?([\s\S]*?)-?\}\}/g)) {
    if (plainPart(line.slice(last, t.index))) return out
    const open = /^\$?\{\{-?/.exec(t[0])?.[0] ?? '{{'
    const close = /-?\}\}$/.exec(t[0])?.[0] ?? '}}'
    pushRun(out, open, 'keyword')
    expression(out, t[1] ?? '', isHelm)
    pushRun(out, close, 'keyword')
    first = false
    last = (t.index ?? 0) + t[0].length
  }
  plainPart(line.slice(last))
  return out
}
