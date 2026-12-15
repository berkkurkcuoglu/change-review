// Go to definition and usages without a language server: imports, the receiver's type, then ranked declarations.

import { infraKind, infraUsages, resolveInfra } from './infra'

/** Where a lookup reads files; paths are absolute unless a repo is given. */
export type DefIO = {
  read(path: string): Promise<string>
  exists(path: string): Promise<boolean>
  /** Lines holding `name` as a whole word, repo-relative paths. */
  grepWord(repo: string, name: string): Promise<Hit[]>
  /** Every tracked file, repo-relative. */
  files(repo: string): Promise<string[]>
}

export type Hit = { file: string; line: number; text: string }
export type Loc = { path: string; line: number; text: string }
/** `found[0]` is the best match; more than one means the caller should let the person choose. */
export type Resolution = { found: Loc[]; via: string }

export type Lang = 'java' | 'kotlin' | 'ts' | 'py' | 'go' | 'other'

export function langOf(file: string): Lang {
  const ext = /\.([A-Za-z0-9]+)$/.exec(file)?.[1]?.toLowerCase() ?? ''
  if (ext === 'java') return 'java'
  if (ext === 'kt' || ext === 'kts') return 'kotlin'
  if (['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs'].includes(ext)) return 'ts'
  if (ext === 'py') return 'py'
  if (ext === 'go') return 'go'
  return 'other'
}

const esc = (s: string) => s.replace(/[$.*+?^()[\]{}|\\]/g, '\\$&')
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const isTestPath = (p: string) => /(^|\/)(test|tests|__tests__|spec|testing)\//.test(p) || /\.(test|spec)\.[a-z]+$/.test(p) || /Test\.(java|kt)$/.test(p)

/** Folds `a/./b` and `a/x/../b`. */
export function normalize(path: string) {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '.' || (part === '' && out.length)) continue
    if (part === '..' && out.length && out[out.length - 1] !== '..') out.pop()
    else out.push(part)
  }
  return out.join('/')
}

/** What a `name` at `col` (1-based) is called on: `x` in `x.name`, `this`, or `?` for a call chain; '' when bare. */
export function receiverOf(lineText: string, col: number): string {
  const before = lineText.slice(0, Math.max(0, col - 1)).replace(/\s+$/, '')
  if (!/(\?\.|\.|::)$/.test(before)) return ''
  const left = before.replace(/(\?\.|\.|::)$/, '').replace(/\s+$/, '')
  if (/[)\]>]$/.test(left)) return '?'
  return /([A-Za-z_$][\w$]*)$/.exec(left)?.[1] ?? '?'
}

const JAVA_MODS = '(?:(?:public|protected|private|static|final|abstract|synchronized|default|native|transient|volatile|strictfp|sealed|non-sealed)\\s+)*'
const NOT_STMT = '(?!(?:return|new|throw|else|case|yield|await|assert|package|import)\\b)'
const KT_MODS = '(?:(?:public|protected|private|internal|open|override|abstract|final|suspend|inline|operator|infix|tailrec|external|data|sealed|enum|annotation|inner|lateinit|const|value|actual|expect)\\s+)*'
const TS_MODS = '(?:(?:export|default|declare|public|private|protected|static|async|readonly|override|abstract|get|set|accessor)\\s+)*'

/** Whether `lineText` declares `name`, and as what. */
export function declKind(lang: Lang, lineText: string, name: string): 'type' | 'func' | 'var' | '' {
  const n = esc(name)
  const line = lineText.replace(/\/\/.*$/, '')
  const has = (re: string) => new RegExp(re).test(line)
  if (lang === 'java' || lang === 'other') {
    if (has(`(?:^|[^\\w$])(?:class|interface|enum|record|@interface)\\s+${n}(?![\\w$])`)) return 'type'
    // A method: modifiers, optional type parameters, a return type, the name, then `(`; never a statement.
    if (has(`^\\s*(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*${JAVA_MODS}(?:<[^>]+>\\s+)?${NOT_STMT}[\\w$.]+(?:<[^;=()]*>)?(?:\\[\\])*\\s+${n}\\s*\\(`)) return 'func'
    // A constructor: modifiers then the class's own name and `(`, never a `new`.
    if (/^[A-Z]/.test(name) && has(`^\\s*(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*${JAVA_MODS.replace('*', '+')}${n}\\s*\\(`)) return 'func'
    if (has(`^\\s*(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*${JAVA_MODS}${NOT_STMT}[\\w$.]+(?:<[^;=()]*>)?(?:\\[\\])*\\s+${n}\\s*(?:=(?!=)|;|,\\s*$)`)) return 'var'
    // An enum constant on its own line.
    if (/^[A-Z][A-Z0-9_]*$/.test(name) && has(`^\\s*${n}\\s*(?:\\(|,|;|\\{|$)`)) return 'var'
    if (lang === 'java') return ''
  }
  if (lang === 'kotlin' || lang === 'other') {
    if (has(`(?:^|[^\\w$])${KT_MODS}(?:class|interface|object|typealias)\\s+${n}(?![\\w$])`)) return 'type'
    if (has(`(?:^|[^\\w$])${KT_MODS}fun\\s+(?:<[^>]*>\\s*)?(?:[\\w.<>?]+\\.)?${n}\\s*[(<]`)) return 'func'
    if (has(`(?:^|[^\\w$(,])${KT_MODS}(?:val|var)\\s+(?:[\\w.<>?]+\\.)?${n}(?![\\w$])`)) return 'var'
    if (has(`[(,]\\s*(?:val|var)\\s+${n}\\s*:`)) return 'var'
    if (lang === 'kotlin') return ''
  }
  if (lang === 'ts' || lang === 'other') {
    if (has(`(?:^|[^\\w$.])(?:class|interface|type|enum|namespace)\\s+${n}(?![\\w$])`)) return 'type'
    if (has(`(?:^|[^\\w$.])function\\s*\\*?\\s+${n}(?![\\w$])`)) return 'func'
    if (has(`(?:^|[^\\w$.])(?:const|let|var)\\s+${n}(?![\\w$])`)) return 'var'
    // Destructuring: `const [a, setA] = …`, `const { x, y: z } = …`.
    if (has(`(?:^|[^\\w$.])(?:const|let|var)\\s*[\\[{][^=]*?(?<![\\w$.:])${n}\\s*(?:[,\\]}]|=[^=>])`)) return 'var'
    if (has(`(?:^|[^\\w$.])(?:const|let|var)\\s*[\\[{][^=]*?:\\s*${n}\\s*[,\\]}]`)) return 'var'
    // A destructured parameter: `function F({ a, b }: Props)`, `({ a, b }) =>`.
    if (has(`(?:\\bfunction\\b[^(]*|=\\s*(?:async\\s*)?|^\\s*(?:export\\s+)?(?:const|let)\\s+[\\w$]+\\s*=\\s*(?:async\\s*)?)\\(\\s*\\{[^}]*(?<![\\w$.:])${n}\\s*(?:[,}]|=[^=>])`)) return 'var'
    // A class member: a method `name(…) {`, or a property `name = …` / `name: Type`.
    if (has(`^\\s*${TS_MODS}\\*?${n}\\s*(?:<[^>]*>)?\\s*\\([^;]*$`) && !/^\s*(?:if|for|while|switch|catch|return)\b/.test(line) && /[{(,]\s*$|\)\s*(?::[^=]+)?\{/.test(line))
      return 'func'
    if (has(`^\\s*${TS_MODS}${n}\\??\\s*[:=](?![=>])`) && !/^\s*(?:case|default)\b/.test(line)) return 'var'
    if (lang === 'ts') return ''
  }
  if (lang === 'py' || lang === 'other') {
    if (has(`^\\s*class\\s+${n}\\b`)) return 'type'
    if (has(`^\\s*(?:async\\s+)?def\\s+${n}\\b`)) return 'func'
    if (has(`^\\s*${n}\\s*(?::[^=]*)?=(?!=)`)) return 'var'
    if (lang === 'py') return ''
  }
  if (lang === 'go' || lang === 'other') {
    if (has(`^\\s*type\\s+${n}\\b`)) return 'type'
    if (has(`^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*[(\\[]`)) return 'func'
    if (has(`^\\s*(?:var|const)\\s+${n}\\b`) || has(`^\\s*${n}\\s*:=`)) return 'var'
  }
  return ''
}

/** Lines (1-based) of `text` that declare `name`, nearest at or above `near` first when it is given. */
export function declsIn(lang: Lang, text: string, name: string, near = 0): number[] {
  const out: number[] = []
  const lines = text.split('\n')
  // Names listed one per line inside a destructuring parameter, `({` … `}: Props)`, are declared there.
  const listed = new RegExp(`^\\s*(?:\\.\\.\\.)?${esc(name)}\\s*(?:=[^=>]|,|$)`)
  const nested = new RegExp(`^\\s*[\\w$]+\\s*:\\s*\\{[^}]*(?<![\\w$.:])${esc(name)}\\s*[,}]`)
  let inParams = false
  lines.forEach((l, i) => {
    if (lang === 'ts' && /(?:^|[(,=]\s*)\(\s*\{\s*$|\bfunction\b[^(]*\(\s*\{\s*$|\b(?:const|let|var)\s*\{\s*$/.test(l)) inParams = true
    else if (inParams && /^\s*\}/.test(l)) inParams = false
    else if (inParams && (listed.test(l) || nested.test(l))) out.push(i + 1)
    if (l.includes(name) && declKind(lang, l, name)) out.push(i + 1)
  })
  if (!near) return out
  const above = out.filter(l => l <= near).reverse()
  return [...above, ...out.filter(l => l > near)]
}

/** The arguments (as text) of the parenthesised list opening at or after `from`; null when it does not close. */
export function argsOf(text: string, from: number): string[] | null {
  const n = argCount(text, from)
  if (n < 0) return null
  if (n === 0) return []
  const open = text.indexOf('(', from)
  const out: string[] = []
  let depth = 0
  let angle = 0
  let start = open + 1
  let quote = ''
  for (let i = open; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) {
      depth--
      if (depth === 0) {
        out.push(text.slice(start, i).trim())
        return out
      }
    } else if (ch === '<' && /[\w$]/.test(text[i - 1] ?? '')) angle++
    else if (ch === '>' && angle > 0 && text[i - 1] !== '-') angle--
    else if (ch === ',' && depth === 1 && angle === 0) {
      out.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  return null
}

/** A declared parameter's simple type: `final @NotNull Map<K, V> m` → `Map`. */
const paramType = (param: string) => {
  const words = param.replace(/@[\w.]+(?:\([^)]*\))?/g, '').replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, '').replace(/\bfinal\b/g, '').trim().split(/\s+/)
  const type = words.length > 1 ? words[words.length - 2] ?? '' : ''
  return type.replace(/\[\]|\.\.\.$/g, '').split('.').pop() ?? ''
}

/** The number of arguments in the parenthesised list opening at or after `from`; -1 when it does not close. */
export function argCount(text: string, from: number): number {
  const open = text.indexOf('(', from)
  if (open < 0 || /\S/.test(text.slice(from, open).replace(/<[^()]*>/g, ''))) return -1
  let depth = 0
  let angle = 0
  let count = 0
  let isEmpty = true
  let quote = ''
  for (let i = open; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    else if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return isEmpty ? 0 : count + 1
    } else if (ch === '<' && /[\w$]/.test(text[i - 1] ?? '')) angle++
    else if (ch === '>' && angle > 0 && text[i - 1] !== '-') angle--
    else if (ch === ',' && depth === 1 && angle === 0) count++
    if (i > open && !/\s/.test(ch)) isEmpty = false
  }
  return -1
}

/**
 * Of several declaration lines, the one whose parameters fit the call: the same count, and where the arguments'
 * types are known, the same types. Else the first.
 */
function byArity(text: string, lines: number[], name: string, args: number, argTypes: string[] = []): number {
  if (args < 0 || lines.length < 2) return lines[0] ?? 0
  const all = text.split('\n')
  const fits = lines.flatMap(l => {
    const chunk = all.slice(l - 1, l + 8).join('\n')
    const at = chunk.search(new RegExp(`(?<![\\w$])${esc(name)}\\s*(?:<[^>]*>)?\\s*\\(`))
    const params = at >= 0 ? argsOf(chunk, at + name.length) : null
    return params && params.length === args ? [{ l, types: params.map(paramType) }] : []
  })
  const typed = fits.find(f => argTypes.some(Boolean) && argTypes.every((t, i) => !t || f.types[i] === t))
  return typed?.l ?? fits[0]?.l ?? lines[0] ?? 0
}

// --- Java -------------------------------------------------------------------

export function javaPackage(text: string) {
  return /^\s*package\s+([\w.]+)/m.exec(text)?.[1] ?? ''
}

/** Simple name → fully qualified name, and the wildcard packages. */
export function javaImports(text: string) {
  const named = new Map<string, string>()
  const wild: string[] = []
  // `import static a.b.Type.MEMBER;`: the member's name → the type's fully qualified name.
  const statics = new Map<string, string>()
  for (const m of text.matchAll(/^\s*import\s+static\s+([\w.]+)\.(\w+)\s*;/gm)) statics.set(m[2] ?? '', m[1] ?? '')
  for (const m of text.matchAll(/^\s*import\s+(?!static\b)([\w.]+)(\.\*)?\s*;/gm)) {
    const fqn = m[1] ?? ''
    if (m[2]) wild.push(fqn)
    else named.set(fqn.slice(fqn.lastIndexOf('.') + 1), fqn)
  }
  return { named, wild, statics }
}

/** The declared type of `variable` in a Java or Kotlin file, nearest declaration at or above `line` first. */
export function typeOfVar(text: string, variable: string, line: number): string {
  const v = esc(variable)
  const lines = text.split('\n')
  const order = [...lines.keys()].filter(i => i < line).reverse().concat([...lines.keys()].filter(i => i >= line))
  const forms = [
    new RegExp(`(?:^|[\\s(,<])([A-Z][\\w$]*)(?:<[^;=()]*>)?(?:\\[\\])?\\s+${v}\\s*(?:[;=,):]|$)`),
    new RegExp(`(?:val|var)?\\s*${v}\\s*:\\s*([A-Z][\\w$]*)`),
    new RegExp(`(?:var|val|const|let|auto)\\s+${v}\\s*=\\s*(?:new\\s+)?([A-Z][\\w$]*)\\s*[(<{]`),
  ]
  for (const i of order) {
    const l = lines[i] ?? ''
    if (!l.includes(variable)) continue
    for (const f of forms) {
      const t = f.exec(l)?.[1]
      if (t) return t
    }
  }
  return ''
}

/** The superclass and interfaces a type's declaration names. */
export function superTypes(text: string, typeName: string): string[] {
  const m = new RegExp(`(?:class|interface|record|object)\\s+${esc(typeName)}\\b[^{]*`).exec(text)
  if (!m) return []
  const head = m[0].replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, '')
  const out: string[] = []
  for (const part of head.split(/\bextends\b|\bimplements\b|:/).slice(1)) for (const t of part.split(',')) {
    const name = /([A-Z][\w$]*)\s*(?:\(|$)/.exec(t.trim())?.[1] ?? /([A-Z][\w$]*)/.exec(t)?.[1]
    if (name) out.push(name)
  }
  return out
}

// --- TypeScript ---------------------------------------------------------------

/** Local name → the module and the name it imports (`default`, `*` or an export's name). */
export function tsImports(text: string) {
  const out = new Map<string, { module: string; imported: string }>()
  for (const m of text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const clause = m[1] ?? ''
    const module = m[2] ?? ''
    const def = /^([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause.trim())?.[1]
    if (def) out.set(def, { module, imported: 'default' })
    const star = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause)?.[1]
    if (star) out.set(star, { module, imported: '*' })
    const braces = /\{([\s\S]*)\}/.exec(clause)?.[1]
    if (braces)
      for (const part of braces.split(',')) {
        const [orig = '', local] = part.replace(/^\s*type\s+/, '').trim().split(/\s+as\s+/)
        if (orig) out.set((local ?? orig).trim(), { module, imported: orig.trim() })
      }
  }
  return out
}

const TS_EXTS = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js']

async function tsPaths(io: DefIO, repo: string, cache: Map<string, unknown>) {
  if (cache.has('paths')) return cache.get('paths') as { base: string; map: [string, string[]][] }
  let base = ''
  let map: [string, string[]][] = []
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const raw = await io.read(`${repo}/${name}`)
    if (!raw) continue
    try {
      // tsconfig allows comments and trailing commas; strings (such as "**/*.ts") are kept whole.
      const plain = raw.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/.*$/gm, m => (m.startsWith('"') ? m : '')).replace(/,(\s*[}\]])/g, '$1')
      const json = JSON.parse(plain) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } }
      base = json.compilerOptions?.baseUrl ?? ''
      map = Object.entries(json.compilerOptions?.paths ?? {})
      break
    } catch {
      continue
    }
  }
  const out = { base, map }
  cache.set('paths', out)
  return out
}

/** The file (repo-relative) a module specifier points to, or ''. */
export async function tsResolve(io: DefIO, repo: string, from: string, module: string, cache: Map<string, unknown>): Promise<string> {
  const bases: string[] = []
  if (module.startsWith('.')) bases.push(normalize(`${dirOf(from)}/${module}`))
  else {
    const { base, map } = await tsPaths(io, repo, cache)
    for (const [pattern, targets] of map) {
      const prefix = pattern.replace(/\*$/, '')
      if (pattern.endsWith('*') ? module.startsWith(prefix) : module === pattern)
        for (const t of targets) bases.push(normalize(`${base || '.'}/${t.replace(/\*$/, '')}${pattern.endsWith('*') ? module.slice(prefix.length) : ''}`))
    }
    if (base) bases.push(normalize(`${base}/${module}`))
  }
  for (const b of bases) for (const ext of TS_EXTS) if (await io.exists(`${repo}/${b}${ext}`)) return `${b}${ext}`.replace(/^\.\//, '')
  return ''
}

// --- resolution ---------------------------------------------------------------

type Ctx = { io: DefIO; repo: string; cache: Map<string, unknown> }

async function readRel(c: Ctx, file: string) {
  const key = `file:${file}`
  if (!c.cache.has(key)) c.cache.set(key, await c.io.read(`${c.repo}/${file}`))
  return c.cache.get(key) as string
}

async function filesOf(c: Ctx) {
  if (!c.cache.has('files')) c.cache.set('files', await c.io.files(c.repo))
  return c.cache.get('files') as string[]
}

const loc = (c: Ctx, file: string, line: number, text: string): Loc => ({ path: `${c.repo}/${file}`, line, text: (text.split('\n')[line - 1] ?? '').trim() })

/** The file declaring a Java/Kotlin type used in `from`: its import, its own package, a wildcard import, else a unique file of that name. */
async function typeFile(c: Ctx, from: string, fromText: string, typeName: string): Promise<string> {
  const lang = langOf(from)
  const ext = lang === 'kotlin' ? ['.kt', '.java'] : ['.java', '.kt']
  const files = await filesOf(c)
  const byPath = (path: string) => files.find(f => ext.some(e => f.endsWith(`/${path}${e}`) || f === `${path}${e}`))
  const { named, wild } = javaImports(fromText)
  const fqn = named.get(typeName)
  if (fqn) {
    const f = byPath(fqn.replace(/\./g, '/'))
    if (f) return f
  }
  for (const e of ext) {
    const same = `${dirOf(from)}/${typeName}${e}`
    if (files.includes(same)) return same
  }
  for (const w of wild) {
    const f = byPath(`${w.replace(/\./g, '/')}/${typeName}`)
    if (f) return f
  }
  // A type nested in this file.
  if (new RegExp(`(?:class|interface|enum|record)\\s+${esc(typeName)}\\b`).test(fromText)) return from
  const named2 = files.filter(f => ext.some(e => f.endsWith(`/${typeName}${e}`)))
  if (named2.length) return rank(from, named2)[0] ?? ''
  return ''
}

/** Paths ordered by closeness to `from`: shared folders first, main code before tests. */
function rank(from: string, paths: string[]): string[] {
  const shared = (p: string) => {
    const a = from.split('/')
    const b = p.split('/')
    let i = 0
    while (i < a.length - 1 && i < b.length - 1 && a[i] === b[i]) i++
    return i
  }
  const score = (p: string) => (p === from ? 1000 : 0) + shared(p) * 10 - (isTestPath(p) && !isTestPath(from) ? 50 : 0)
  return [...paths].sort((x, y) => score(y) - score(x))
}

/** `name`'s declaration in a type's file, else in its supertypes (two levels). */
async function memberIn(c: Ctx, file: string, typeName: string, name: string, args = -1, depth = 0, argTypes: string[] = []): Promise<Loc | null> {
  const text = await readRel(c, file)
  const lines = declsIn(langOf(file), text, name).filter(l => declKind(langOf(file), text.split('\n')[l - 1] ?? '', name) !== 'type' || name === typeName)
  if (lines.length) return loc(c, file, byArity(text, lines, name, args, argTypes) || 1, text)
  // A generated accessor (Lombok's getX/setX/isX, a record's x()) opens the field it reads or writes.
  const field = /^(?:get|set|is)([A-Z][\w$]*)$/.exec(name)?.[1]
  const prop = field ? field.charAt(0).toLowerCase() + field.slice(1) : /\brecord\b/.test(text) ? name : ''
  if (prop) {
    const all = text.split('\n')
    const fieldLine = declsIn(langOf(file), text, prop).find(l => declKind(langOf(file), all[l - 1] ?? '', prop) === 'var')
      ?? (/\brecord\b/.test(text) ? all.findIndex(l => new RegExp(`\\brecord\\s+${esc(typeName)}\\s*\\([^)]*\\b${esc(prop)}\\b`).test(l)) + 1 : 0)
    if (fieldLine) return loc(c, file, fieldLine, text)
  }
  if (depth >= 2) return null
  for (const sup of superTypes(text, typeName)) {
    const f = await typeFile(c, file, text, sup)
    if (f) {
      const hit = await memberIn(c, f, sup, name, args, depth + 1, argTypes)
      if (hit) return hit
    }
  }
  return null
}

/** A TS module's export of `name` (or its default), following `export … from` one or two levels. */
async function tsExport(c: Ctx, file: string, name: string, imported: string, depth = 0): Promise<Loc | null> {
  const text = await readRel(c, file)
  if (!text) return null
  if (imported === 'default') {
    const lines = text.split('\n')
    const i = lines.findIndex(l => /^\s*export\s+default\b/.test(l))
    if (i >= 0) {
      const ref = /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/.exec(lines[i] ?? '')?.[1]
      const decl = ref ? declsIn('ts', text, ref)[0] : 0
      return loc(c, file, decl || i + 1, text)
    }
  }
  const want = imported === 'default' || imported === '*' ? name : imported
  const own = declsIn('ts', text, want)
  if (own.length) return loc(c, file, own.find(l => /\bexport\b/.test(text.split('\n')[l - 1] ?? '')) ?? own[0] ?? 1, text)
  if (depth >= 2) return null
  for (const m of text.matchAll(/export\s+(\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g)) {
    const list = m[1] ?? ''
    let inner = want
    if (list !== '*') {
      const part = list.slice(1, -1).split(',').map(s => s.trim().split(/\s+as\s+/)).find(([o, a]) => (a ?? o) === want)
      if (!part) continue
      inner = part[0] ?? want
    }
    const next = await tsResolve(c.io, c.repo, file, m[2] ?? '', c.cache)
    if (next) {
      const hit = await tsExport(c, next, inner, inner === 'default' ? 'default' : inner, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

/**
 * Where `name` at `col` on line `lineNo` of `file` (repo-relative) is declared: the same file's scope, then what
 * the file imports, then the receiver's type, then every declaration in the repo, ranked by closeness.
 */
export async function resolveDefinition(io: DefIO, repo: string, file: string, lineNo: number, lineText: string, name: string, col: number, cache = new Map<string, unknown>()): Promise<Resolution | null> {
  // Infra files have their own references (var., .Values., steps.); a word search there only misleads.
  if (infraKind(file)) return resolveInfra(io, repo, file, lineText, col)
  const c: Ctx = { io, repo, cache }
  const lang = langOf(file)
  const text = await readRel(c, file)
  const recv = receiverOf(lineText, col)
  const isMember = recv !== '' && recv !== 'this' && recv !== 'self' && recv !== 'super'
  const here = lineNo
  const args = argCount(lineText, col - 1 + name.length)
  const argTypes = (argsOf(lineText, col - 1 + name.length) ?? []).map(a => (/^[A-Za-z_$][\w$]*$/.test(a) ? typeOfVar(text, a, here) : ''))
  const isNew = /\bnew\s+$/.test(lineText.slice(0, Math.max(0, col - 1)))

  if (!isMember) {
    const local = declsIn(lang, text, name, here).filter(l => l !== here || declKind(lang, lineText, name) === '')
    const all = text.split('\n')
    const funcs = local.filter(l => declKind(lang, all[l - 1] ?? '', name) === 'func')
    const pickLocal = args >= 0 && funcs.length > 1 ? byArity(text, funcs, name, args) : local[0]
    if (pickLocal && pickLocal !== here && !isNew) return { found: [loc(c, file, pickLocal, text)], via: 'same file' }
    if (lang === 'java' || lang === 'kotlin') {
      const owner = javaImports(text).statics.get(name)
      if (owner) {
        const ownerName = owner.slice(owner.lastIndexOf('.') + 1)
        const f = await typeFile(c, file, text, ownerName)
        const hit = f ? await memberIn(c, f, ownerName, name, args) : null
        if (hit) return { found: [hit], via: 'import' }
      }
    }
    if (lang === 'ts') {
      const imp = tsImports(text).get(name)
      if (imp) {
        const target = await tsResolve(io, repo, file, imp.module, cache)
        if (target) {
          const hit = await tsExport(c, target, name, imp.imported)
          if (hit) return { found: [hit], via: 'import' }
          return { found: [loc(c, target, 1, await readRel(c, target))], via: 'import' }
        }
        return null
      }
    }
    if ((lang === 'java' || lang === 'kotlin') && /^[A-Z]/.test(name)) {
      const f = await typeFile(c, file, text, name)
      if (f) {
        const t = await readRel(c, f)
        // A type, `new X(…)` included, opens the class itself rather than a constructor.
        const tl = t.split('\n')
        const line = declsIn(langOf(f), t, name).find(l => declKind(langOf(f), tl[l - 1] ?? '', name) === 'type')
        if (line) return { found: [loc(c, f, line, t)], via: f === file ? 'same file' : 'import' }
      }
    }
    // An inherited member called without a receiver.
    if ((lang === 'java' || lang === 'kotlin') && (recv === '' || recv === 'this' || recv === 'super')) {
      const own = enclosingType(text, here) || /(?:class|interface|object|record)\s+([A-Z][\w$]*)/.exec(text)?.[1]
      if (own) {
        const hit = await memberIn(c, file, own, name, args)
        if (hit && !(hit.path === `${repo}/${file}` && hit.line === here)) return { found: [hit], via: 'type' }
      }
    }
  } else if (lang === 'java' || lang === 'kotlin' || lang === 'ts') {
    const typeName = /^[A-Z]/.test(recv) ? recv : recv === '?' ? '' : typeOfVar(text, recv, here)
    if (typeName && lang !== 'ts') {
      const f = await typeFile(c, file, text, typeName)
      if (f) {
        const hit = await memberIn(c, f, typeName, name, args, 0, argTypes)
        if (hit) return { found: [hit], via: 'type' }
      }
    }
    if (lang === 'ts' && recv !== '?') {
      // `ROUTES.videos.channel(…)`: follow the chain's root through its import, then find the member there.
      const root = /([A-Za-z_$][\w$]*)(?:\??\.[A-Za-z_$][\w$]*)*\??\.\s*$/.exec(lineText.slice(0, Math.max(0, col - 1)))?.[1] ?? recv
      const imp = tsImports(text).get(root) ?? tsImports(text).get(typeName || recv)
      if (imp) {
        const target = await tsResolve(io, repo, file, imp.module, cache)
        if (target) {
          const t = await readRel(c, target)
          const lines = declsIn('ts', t, name)
          if (lines.length) return { found: [loc(c, target, lines[0] ?? 1, t)], via: 'import' }
        }
      }
    }
  }

  // Every declaration of the name in the repo, closest first; members only for a call on something.
  const hits = (await io.grepWord(repo, name)).filter(h => {
    if (h.file === file && h.line === here) return false
    const kind = declKind(langOf(h.file), h.text, name)
    if (!kind) return false
    return !isMember || kind !== 'type'
  })
  if (!hits.length) return null
  const order = rank(file, [...new Set(hits.map(h => h.file))])
  const sorted = [...hits].sort((a, b) => order.indexOf(a.file) - order.indexOf(b.file) || a.line - b.line)
  const top = sorted[0] as Hit
  const found = sorted.map(h => ({ path: `${repo}/${h.file}`, line: h.line, text: h.text.trim() }))
  // One clear winner (this file or its own folder, and nothing else there) jumps; otherwise the person chooses.
  const close = (h: Hit) => h.file === file || dirOf(h.file) === dirOf(file)
  if (close(top) && sorted.filter(close).length === 1) return { found: [found[0] as Loc], via: 'text search' }
  if (sorted.length === 1) return { found, via: 'text search' }
  return { found: found.slice(0, 30), via: 'text search' }
}

/** The type whose body holds `line`: types are tracked by their braces, so a nested type above does not count. */
export function enclosingType(text: string, line: number): string {
  const stack: { name: string; depth: number }[] = []
  let depth = 0
  let pending = ''
  const lines = text.split('\n')
  for (let i = 0; i < Math.min(line, lines.length); i++) {
    const l = (lines[i] ?? '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g, '')
    if (i === line - 1) break
    const decl = /^\s*\*/.test(l) ? null : /(?:^|[^\w$.])(?:class|interface|enum|record|object)\s+([A-Z][\w$]*)/.exec(l)
    if (decl) pending = decl[1] ?? ''
    for (const ch of l) {
      if (ch === '{') {
        depth++
        if (pending) {
          stack.push({ name: pending, depth })
          pending = ''
        }
      } else if (ch === '}') {
        while (stack.length && (stack[stack.length - 1]?.depth ?? 0) >= depth) stack.pop()
        depth--
      }
    }
  }
  return stack[stack.length - 1]?.name ?? pending
}

const isNoise = (text: string) => /^\s*(?:import\b|package\b|\/\/|\*|\/\*|#)/.test(text)

/**
 * Where `def` (the declaration of `name`) is used: its own file's lines, and elsewhere only uses that reach it —
 * a member called on its type (or a sub- or supertype), a TS export imported from its module. Tests, imports and
 * comments are left out; `hiddenTests` counts the test lines dropped.
 */
export async function findUsages(io: DefIO, repo: string, name: string, def?: Loc, includeTests = false): Promise<{ items: Loc[]; hiddenTests: number }> {
  const c: Ctx = { io, repo, cache: new Map() }
  const defRel = def && def.path.startsWith(`${repo}/`) ? def.path.slice(repo.length + 1) : ''
  if (def && defRel && infraKind(defRel)) return { items: ((await infraUsages(io, repo, defRel, def.line)) ?? []).slice(0, 300), hiddenTests: 0 }
  const hits = (await io.grepWord(repo, name)).filter(h => !(defRel && h.file === defRel && h.line === def?.line) && !isNoise(h.text))
  // Tests are filtered like any other use, then left out and counted.
  const out = (list: Hit[]) => {
    const isHidden = (h: Hit) => !includeTests && isTestPath(h.file) && h.file !== defRel
    const shown = list.filter(h => !isHidden(h))
    return { items: shown.slice(0, 300).map(h => ({ path: `${repo}/${h.file}`, line: h.line, text: h.text.trim() })), hiddenTests: list.length - shown.length }
  }
  if (!defRel || !def) return out(hits)
  const lang = langOf(defRel)
  const defText = await readRel(c, defRel)
  const kind = declKind(lang, defText.split('\n')[def.line - 1] ?? '', name)
  const owner = enclosingType(defText, def.line)
  const sameFileFirst = (list: Hit[]) => [...list].sort((a, b) => Number(b.file === defRel) - Number(a.file === defRel))

  // A local variable or parameter: only its own file.
  const isTopLevel = lang === 'ts' ? /^\s*export\b|^(?:const|let|function|class|interface|type|enum)\b/.test(defText.split('\n')[def.line - 1] ?? '') : !!owner
  const defLine = defText.split('\n')[def.line - 1] ?? ''
  // A TS property or method of an exported object or class is reached through its module, not only its own file.
  const isMember = lang === 'ts' && !isTopLevel && !/(?:^|[^\w$.])(?:const|let|var)\b/.test(defLine) && new RegExp(`^\\s*(?:[\\w$]+\\s+)*${esc(name)}\\??\\s*[:(=<]`).test(defLine)
  if ((kind === 'var' || lang === 'ts') && !isTopLevel && !isMember) return out(hits.filter(h => h.file === defRel))
  if (kind === 'type') return out(sameFileFirst(hits))

  if ((lang === 'java' || lang === 'kotlin') && owner && name !== owner) {
    // The types a call can go through: the owner, its supertypes, and the types that extend or implement it.
    const related = new Set([owner, ...superTypes(defText, owner)])
    for (const h of await io.grepWord(repo, owner)) {
      const m = new RegExp(`(?:class|interface|record|object)\\s+([A-Z][\\w$]*)[^{]*\\b(?:extends|implements)\\b[^{]*\\b${esc(owner)}\\b`).exec(h.text)
      if (m?.[1]) related.add(m[1])
    }
    const kept: Hit[] = []
    for (const h of hits) {
      const text = await readRel(c, h.file)
      const col = h.text.search(new RegExp(`(?<![\\w$])${esc(name)}(?![\\w$])`)) + 1
      const recv = receiverOf(h.text, col)
      const fileType = /(?:class|interface|object|record)\s+([A-Z][\w$]*)/.exec(text)?.[1] ?? ''
      const fileSupers = fileType ? superTypes(text, fileType) : []
      const inFamily = related.has(fileType) || fileSupers.some(t => related.has(t))
      if (recv === '' || recv === 'this' || recv === 'super') {
        const isStaticImport = new RegExp(`^\\s*import\\s+static\\s+[\\w.]*\\b${esc(owner)}\\.(?:${esc(name)}|\\*)\\s*;`, 'm').test(text)
        if (h.file === defRel || inFamily || isStaticImport) kept.push(h)
        continue
      }
      const type = /^[A-Z]/.test(recv) ? recv : recv === '?' ? '' : typeOfVar(text, recv, h.line)
      if (type ? related.has(type) : [...related].some(t => new RegExp(`\\b${esc(t)}\\b`).test(text))) kept.push(h)
    }
    return out(sameFileFirst(kept))
  }

  if (lang === 'ts' && (isTopLevel || isMember)) {
    const kept: Hit[] = []
    const reaches = new Map<string, boolean>()
    for (const h of hits) {
      if (!reaches.has(h.file)) {
        let ok = h.file === defRel
        if (!ok) {
          const imports = tsImports(await readRel(c, h.file))
          const wanted = isTopLevel ? [imports.get(name)] : [...imports.values()]
          for (const imp of wanted) if (!ok && imp) ok = (await tsResolve(io, repo, h.file, imp.module, c.cache)) === defRel
        }
        reaches.set(h.file, ok)
      }
      if (reaches.get(h.file)) kept.push(h)
    }
    return out(sameFileFirst(kept))
  }
  return out(sameFileFirst(hits))
}

/** Every `path:line` in a tool's text answer, in order, without repeats. */
export function parseLocations(text: string): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = []
  for (const m of text.matchAll(/((?:[A-Za-z]:)?[^\s:()'"]*[^\s:()'"/]\.[A-Za-z0-9]+):(\d+)/g)) {
    const one = { path: m[1] ?? '', line: Number(m[2]) }
    if (!out.some(o => o.path === one.path && o.line === one.line)) out.push(one)
  }
  return out
}

// --- highlighting -------------------------------------------------------------

/** A run of a code line and what it is, for colouring. */
export type Token = {
  text: string
  kind: 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type' | 'annotation' | 'function' | 'functionDeclaration' | 'constant' | 'property' | 'parameter' | 'variable' | 'tag' | 'attribute' | 'typeParameter' | 'docTag'
}

export const KEYWORDS = new Set(
  (
    'abstract as async await break case catch class const continue data def default delete do else enum export extends false final finally for from fun func function get go if implements import in instanceof interface internal is let new nil null object of open override package private protected public readonly record return sealed set static struct super suspend switch synchronized this throw throws true try type typeof val var void when while with yield ' +
    'lambda pass raise elif except None True False self range defer chan map select fallthrough ' +
    'boolean byte char double float int long short undefined unknown any never string number bigint symbol keyof infer satisfies declare module namespace assert'
  ).split(' '),
)

/**
 * Splits one line of code into runs: keywords, strings, comments, numbers, types and annotations.
 * `inComment` says the line starts inside a block comment; the result says whether the next one does.
 */
export function tokenize(line: string, inComment = false): { tokens: Token[]; inComment: boolean } {
  const tokens: Token[] = []
  const push = (text: string, kind: Token['kind']) => {
    if (!text) return
    const last = tokens[tokens.length - 1]
    if (last && last.kind === kind) last.text += text
    else tokens.push({ text, kind })
  }
  let i = 0
  if (inComment) {
    const end = line.indexOf('*/')
    if (end < 0) return { tokens: [{ text: line, kind: 'comment' }], inComment: true }
    push(line.slice(0, end + 2), 'comment')
    i = end + 2
  }
  while (i < line.length) {
    const rest = line.slice(i)
    const ch = line[i] ?? ''
    if (rest.startsWith('//') || (ch === '#' && /^\s*$/.test(line.slice(0, i)))) {
      push(rest, 'comment')
      break
    }
    if (rest.startsWith('/*')) {
      const end = line.indexOf('*/', i + 2)
      if (end < 0) {
        push(rest, 'comment')
        return { tokens, inComment: true }
      }
      push(line.slice(i, end + 2), 'comment')
      i = end + 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < line.length && line[j] !== ch) j += line[j] === '\\' ? 2 : 1
      push(line.slice(i, j + 1), 'string')
      i = j + 1
      continue
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(rest)?.[0]
    if (word) {
      const after = line.slice(i + word.length)
      const before = line.slice(0, i)
      const isCall = /^\s*(?:<[^<>()]*>)?\s*\(/.test(after)
      // A call right after a type or modifier word (`public void run(`, `fun run(`) declares it.
      const isDeclaration = isCall && /(?:^|[\s(])(?:[A-Za-z_$][\w$<>\[\],.?]*|fun|function|def|func)\s+$/.test(before) && !/\b(?:new|return|await|throw|else)\s+$/.test(before)
      push(
        word,
        line[i - 1] === '@' ? 'annotation'
        : KEYWORDS.has(word) ? 'keyword'
        : /^[A-Z][A-Z0-9_]+$/.test(word) ? 'constant'
        : /^[A-Z]/.test(word) ? 'type'
        : isDeclaration ? 'functionDeclaration'
        : isCall ? 'function'
        : /(?:\?\.|\.)$/.test(before) ? 'property'
        : 'plain',
      )
      i += word.length
      continue
    }
    const num = /^\d[\d_]*(?:\.\d+)?[lLfFdD]?/.exec(rest)?.[0]
    if (num && !/[\w$]/.test(line[i - 1] ?? '')) {
      push(num, 'number')
      i += num.length
      continue
    }
    push(ch, ch === '@' && /[A-Za-z]/.test(line[i + 1] ?? '') ? 'annotation' : 'plain')
    i++
  }
  return { tokens, inComment: false }
}

/** Whether `name` at `col` is itself being declared on this line (then an IDE shows its usages, not a definition). */
export function declaredHere(lang: Lang, lineText: string, name: string, col: number): boolean {
  if (!declKind(lang, lineText, name)) return false
  // The declared name is the last occurrence before `=`, `(`, `:` or `;` in the declaration part of the line.
  const head = lineText.split(/=(?!=)/)[0] ?? lineText
  const at = head.search(new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`))
  if (at < 0) return false
  return col - 1 === at || col - 1 === head.lastIndexOf(name)
}

/** The type a variable, field or parameter is declared with, as written on its declaration line: `VideoEntity` in `VideoEntity v = …`. */
export function declaredType(lang: Lang, declLine: string, name: string): string {
  const n = esc(name)
  const skip = new Set(['String', 'Integer', 'Long', 'Boolean', 'Double', 'Object', 'List', 'Set', 'Map', 'Optional', 'Collection', 'Array', 'Promise', 'Record', 'Partial', 'Readonly'])
  const pick = (t?: string) => (t && !skip.has(t) ? t : '')
  if (lang === 'java' || lang === 'other') {
    const m = new RegExp(`([A-Z][\\w$]*)(?:<([^;=()]*)>)?(?:\\[\\])?\\s+${n}\\s*(?:[;=,):]|$)`).exec(declLine)
    if (m) return pick(m[1]) || pick(/([A-Z][\w$]*)\s*>?\s*$/.exec(m[2] ?? '')?.[1])
  }
  const t = new RegExp(`(?<![\\w$])${n}\\??\\s*:\\s*(?:readonly\\s+)?([A-Z][\\w$]*)(?:<([^>]*)>)?`).exec(declLine)
  if (t) return pick(t[1]) || pick(/([A-Z][\w$]*)/.exec(t[2] ?? '')?.[1])
  const created = new RegExp(`(?<![\\w$])${n}\\s*=\\s*(?:await\\s+)?new\\s+([A-Z][\\w$]*)`).exec(declLine)
  return pick(created?.[1])
}

/** Where the type named `typeName`, as seen from `file`, is declared: its import, its package, or a ranked text search. */
export async function resolveType(io: DefIO, repo: string, file: string, typeName: string, cache = new Map<string, unknown>()): Promise<Loc | null> {
  const r = await resolveDefinition(io, repo, file, 0, typeName, typeName, 1, cache)
  const first = r?.found[0]
  if (!first || r.found.length > 1) return null
  const text = await io.read(first.path)
  return declKind(langOf(first.path), text.split('\n')[first.line - 1] ?? '', typeName) === 'type' ? first : null
}
