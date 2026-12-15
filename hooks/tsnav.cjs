// The repo's own TypeScript language service (what VS Code uses), answering over a Unix socket, or on Windows over
// 127.0.0.1 (the engine's fetch reaches no named pipe). Every request carries the token it prints: READY <token> [port].
// Usage: node tsnav.cjs <socket path, or tcp> <repo> <dir to load typescript from>
// POST {op: 'def' | 'type' | 'refs', file, line, cols: number[]} or {op: 'classify', file}; paths absolute, line/col 1-based.
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')

// TypeScript names files with forward slashes on every OS; the mod's questions are spelled the same way.
const toSlash = f => String(f || '').replace(/\\/g, '/')
const [socket, rawRepo, tsFrom] = process.argv.slice(2)
const repo = toSlash(rawRepo)
let ts
try {
  ts = require(require.resolve('typescript', { paths: [tsFrom || repo, repo] }))
} catch {
  console.log('NO_TYPESCRIPT')
  process.exit(2)
}
// TypeScript 7 (the native compiler) no longer ships this JavaScript language-service API: the rules answer instead.
if (typeof ts.createLanguageService !== 'function' || typeof ts.parseJsonConfigFileContent !== 'function') {
  console.log(`NO_TYPESCRIPT ${ts.version || 'unknown'} has no language-service API`)
  process.exit(2)
}

const configPath = ['tsconfig.json', 'jsconfig.json'].map(n => path.join(repo, n)).find(p => fs.existsSync(p))
const parsed = configPath
  ? ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, repo)
  : { fileNames: [], options: { allowJs: true, jsx: ts.JsxEmit.Preserve } }
const extra = new Set()
const version = f => {
  try {
    return String(fs.statSync(f).mtimeMs)
  } catch {
    return '0'
  }
}
const host = {
  getScriptFileNames: () => [...parsed.fileNames, ...extra],
  getScriptVersion: version,
  getScriptSnapshot: f => (fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined),
  getCurrentDirectory: () => repo,
  getCompilationSettings: () => parsed.options,
  getDefaultLibFileName: o => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists,
  readFile: ts.sys.readFile,
  readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists,
  getDirectories: ts.sys.getDirectories,
}
const ls = ts.createLanguageService(host, ts.createDocumentRegistry())

const sourceOf = file => {
  if (!host.getScriptFileNames().includes(file)) extra.add(file)
  return ls.getProgram()?.getSourceFile(file)
}
const place = (fileName, start) => {
  const sf = ls.getProgram()?.getSourceFile(fileName)
  if (!sf) return null
  const lc = sf.getLineAndCharacterOfPosition(start)
  return { path: fileName, line: lc.line + 1, col: lc.character + 1, text: (sf.text.split('\n')[lc.line] || '').trim() }
}
const posOf = (sf, line, col) => sf.getPositionOfLineAndCharacter(line - 1, Math.max(0, col - 1))

// Semantic token types and modifiers as the TypeScript classifier 2020 format encodes them.
const TYPES = ['class', 'enum', 'interface', 'namespace', 'typeParameter', 'type', 'parameter', 'variable', 'enumMember', 'property', 'function', 'member']
const MODS = ['declaration', 'static', 'async', 'readonly', 'defaultLibrary', 'local']
const SYNTAX = {
  [ts.ClassificationType.comment]: 'comment', [ts.ClassificationType.keyword]: 'keyword', [ts.ClassificationType.numericLiteral]: 'number',
  [ts.ClassificationType.bigintLiteral]: 'number', [ts.ClassificationType.stringLiteral]: 'string', [ts.ClassificationType.regularExpressionLiteral]: 'string',
  [ts.ClassificationType.jsxText]: 'plain', [ts.ClassificationType.jsxAttributeStringLiteralValue]: 'string', [ts.ClassificationType.jsxOpenTagName]: 'tag',
  [ts.ClassificationType.jsxCloseTagName]: 'tag', [ts.ClassificationType.jsxSelfClosingTagName]: 'tag', [ts.ClassificationType.jsxAttribute]: 'attribute',
  [ts.ClassificationType.docCommentTagName]: 'docTag',
}

function classify(file) {
  const sf = sourceOf(file)
  if (!sf) return {}
  const span = { start: 0, length: sf.text.length }
  const lines = {}
  const add = (start, length, kind) => {
    const lc = sf.getLineAndCharacterOfPosition(start)
    // A token spanning lines (a block comment, a template) is split at each line end.
    let rest = length
    let pos = start
    let line = lc.line
    let col = lc.character
    while (rest > 0) {
      const lineEnd = sf.getLineEndOfPosition(pos)
      const len = Math.min(rest, lineEnd - pos)
      if (len > 0) (lines[line + 1] = lines[line + 1] || []).push([col + 1, len, kind])
      rest -= len + 1
      pos = lineEnd + 1
      line++
      col = 0
    }
  }
  const syn = ls.getEncodedSyntacticClassifications(file, span).spans
  for (let i = 0; i < syn.length; i += 3) {
    const kind = SYNTAX[syn[i + 2]]
    if (kind && kind !== 'plain') add(syn[i], syn[i + 1], kind)
  }
  const sem = ls.getEncodedSemanticClassifications(file, span, ts.SemanticClassificationFormat.TwentyTwenty).spans
  for (let i = 0; i < sem.length; i += 3) {
    const code = sem[i + 2]
    const type = TYPES[(code >> 8) - 1]
    if (!type) continue
    const mods = MODS.filter((_, b) => code & (1 << b))
    const kind =
      type === 'class' || type === 'interface' || type === 'enum' || type === 'type' || type === 'namespace' ? 'type'
      : type === 'typeParameter' ? 'typeParameter'
      : type === 'function' || type === 'member' ? (mods.includes('declaration') ? 'functionDeclaration' : 'function')
      : type === 'parameter' ? 'parameter'
      : type === 'property' || type === 'enumMember' ? (mods.includes('readonly') && type === 'enumMember' ? 'constant' : 'property')
      : type === 'variable' ? (mods.includes('readonly') && !mods.includes('local') ? 'constant' : 'variable')
      : ''
    if (kind) add(sem[i], sem[i + 1], kind)
  }
  for (const l of Object.keys(lines)) lines[l].sort((a, b) => a[0] - b[0])
  return lines
}

function answer(q) {
  q = { ...q, file: toSlash(q.file) }
  const sf = sourceOf(q.file)
  if (!sf) return { error: 'not in the TypeScript program' }
  if (q.op === 'classify') return { lines: classify(q.file) }
  const results = (q.cols || []).map(col => {
    const pos = posOf(sf, q.line, col)
    const list =
      q.op === 'def' ? ls.getDefinitionAtPosition(q.file, pos)
      : q.op === 'type' ? ls.getTypeDefinitionAtPosition(q.file, pos)
      : q.op === 'refs' ? ls.getReferencesAtPosition(q.file, pos)
      : []
    return (list || []).map(d => ({ ...place(d.fileName, d.textSpan.start), isDefinition: !!d.isDefinition || q.op === 'def', inLib: /[\\/]node_modules[\\/]/.test(d.fileName) })).filter(p => p.path)
  })
  return { results }
}

const token = crypto.randomBytes(16).toString('hex')
const isTcp = socket === 'tcp'
if (!isTcp) {
  try {
    fs.unlinkSync(socket)
  } catch {}
}
const server = http.createServer((req, res) => {
  // Only the mod that started this helper knows the token: other local programs get nothing.
  if (req.headers['x-change-review-token'] !== token) {
    res.statusCode = 403
    return res.end()
  }
  let body = ''
  req.on('data', d => (body += d))
  req.on('end', () => {
    let out
    try {
      out = answer(JSON.parse(body))
    } catch (err) {
      out = { error: String(err && err.message ? err.message : err) }
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(out))
  })
})
const onListening = () => {
  // Warm the program so the first question is fast.
  ls.getProgram()
  console.log(isTcp ? `READY ${token} ${server.address().port}` : `READY ${token}`)
}
if (isTcp) server.listen(0, '127.0.0.1', onListening)
else server.listen(socket, onListening)
// The mod ends the spawn when it unloads; if the parent dies without that, the helper leaves too.
// Unix re-parents an orphan (ppid changes); Windows does not, so the parent is also checked for being alive.
const parent = process.ppid
const isAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}
setInterval(() => {
  if (process.ppid !== parent || !isAlive(parent)) process.exit(0)
}, 5000).unref()
server.on('close', () => process.exit(0))
