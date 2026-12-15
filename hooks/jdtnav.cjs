// jdtls (Eclipse's Java language server) for one checkout, rooted there and nowhere wider, asked over a Unix socket.
// Usage: node jdtnav.cjs <socket> <repo> <jdtls launcher> <lombok jar or ''> <index dir>
// POST {op: 'def' | 'type' | 'refs', file, line, cols: number[]}: paths absolute, line/col 1-based.
// Until jdtls has imported the projects it answers {indexing: true}, and the mod's own rules answer meanwhile.
'use strict'
const fs = require('fs')
const http = require('http')
const { spawn } = require('child_process')
const { pathToFileURL, fileURLToPath } = require('url')

const [socket, repo, launcher, lombok, dataDir] = process.argv.slice(2)
main()

// One helper per checkout: the first to create the lock file (atomically) owns it; a lock whose owner is gone is taken over.
function main() {
  const lock = `${socket}.lock`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' })
      process.on('exit', () => {
        try {
          if (fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.unlinkSync(lock)
        } catch {}
      })
      return run()
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const owner = Number(fs.readFileSync(lock, 'utf8'))
      if (isAlive(owner)) {
        console.log('SHARED')
        process.exit(0)
      }
      try {
        fs.unlinkSync(lock)
      } catch {}
    }
  }
  console.log('SHARED')
  process.exit(0)
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function run() {
const args = ['-data', dataDir, '--jvm-arg=-Xmx2G']
if (lombok) args.push(`--jvm-arg=-javaagent:${lombok}`)
const server = spawn(launcher, args, { cwd: repo, stdio: ['pipe', 'pipe', 'ignore'] })
server.on('exit', () => process.exit(0))
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => (server.kill(), process.exit(0)))
process.on('exit', () => server.kill())

let nextId = 1
const pending = new Map()
let isReady = false
const opened = new Set()

function send(msg) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...msg })
  server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
}
function request(method, params, timeoutMs = 60000) {
  const id = nextId++
  send({ id, method, params })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (pending.delete(id), reject(new Error(`${method} timed out`))), timeoutMs)
    pending.set(id, { resolve: v => (clearTimeout(timer), resolve(v)), reject: e => (clearTimeout(timer), reject(e)) })
  })
}

let buffer = Buffer.alloc(0)
server.stdout.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk])
  for (;;) {
    const head = buffer.indexOf('\r\n\r\n')
    if (head < 0) return
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.slice(0, head).toString())?.[1] ?? 0)
    if (buffer.length < head + 4 + length) return
    const msg = JSON.parse(buffer.slice(head + 4, head + 4 + length).toString())
    buffer = buffer.slice(head + 4 + length)
    if (msg.id !== undefined && !msg.method) {
      const p = pending.get(msg.id)
      pending.delete(msg.id)
      if (p) msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
    } else if (msg.id !== undefined) {
      // A request from the server (configuration, progress, registrations): an empty answer is enough.
      send({ id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params?.items ?? []).map(() => null) : null })
    } else if (msg.method === 'language/status' && msg.params?.type === 'ServiceReady') {
      isReady = true
      console.log('INDEXED')
    }
  }
})

const uri = file => pathToFileURL(file).href
const lineOf = (file, line) => {
  try {
    return (fs.readFileSync(file, 'utf8').split('\n')[line - 1] || '').trim()
  } catch {
    return ''
  }
}

async function open(file) {
  if (opened.has(file)) return
  opened.add(file)
  send({ method: 'textDocument/didOpen', params: { textDocument: { uri: uri(file), languageId: 'java', version: 1, text: fs.readFileSync(file, 'utf8') } } })
}

function places(result, isDefinition) {
  const list = !result ? [] : Array.isArray(result) ? result : [result]
  return list
    .map(l => ({ uri: l.targetUri ?? l.uri, range: l.targetSelectionRange ?? l.range }))
    .filter(l => l.uri && l.uri.startsWith('file:'))
    .map(l => {
      const path = fileURLToPath(l.uri)
      const line = l.range.start.line + 1
      return { path, line, col: l.range.start.character + 1, text: lineOf(path, line), isDefinition, inLib: !path.startsWith(repo) }
    })
}

async function answer(q) {
  if (q.op === 'ping') return { ok: true }
  if (!isReady) return { indexing: true }
  await open(q.file)
  const method = q.op === 'def' ? 'textDocument/definition' : q.op === 'type' ? 'textDocument/typeDefinition' : 'textDocument/references'
  const results = []
  for (const col of q.cols || []) {
    const params = { textDocument: { uri: uri(q.file) }, position: { line: q.line - 1, character: col - 1 } }
    if (q.op === 'refs') params.context = { includeDeclaration: false }
    results.push(places(await request(method, params).catch(() => null), q.op !== 'refs'))
  }
  return { results }
}

;(async () => {
  await request(
    'initialize',
    {
      processId: process.pid,
      rootUri: uri(repo),
      workspaceFolders: [{ uri: uri(repo), name: 'review' }],
      capabilities: { textDocument: { definition: { linkSupport: true }, typeDefinition: { linkSupport: true }, references: {} }, workspace: { configuration: true } },
      initializationOptions: { extendedClientCapabilities: { progressReportProvider: false }, settings: { java: { autobuild: { enabled: false } } } },
    },
    120000,
  )
  send({ method: 'initialized', params: {} })
})().catch(err => {
  console.log(`FAILED ${err.message}`)
  process.exit(2)
})

try {
  fs.unlinkSync(socket)
} catch {}
http
  .createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d))
    req.on('end', async () => {
      let out
      try {
        out = await answer(JSON.parse(body))
      } catch (err) {
        out = { error: String(err && err.message ? err.message : err) }
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(out))
    })
  })
  .listen(socket, () => console.log('READY'))

// The mod ends the spawn when it unloads; if the parent dies without that, the helper and jdtls leave too.
const parent = process.ppid
setInterval(() => {
  if (process.ppid !== parent) {
    server.kill()
    process.exit(0)
  }
}, 5000).unref()
}
