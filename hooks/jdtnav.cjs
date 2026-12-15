// jdtls (Eclipse's Java language server) for one checkout, rooted there and nowhere wider, asked over a Unix socket,
// or on Windows over 127.0.0.1 (the engine's fetch reaches no named pipe). Every request carries the token it prints,
// READY <token> [port], which it also writes to <index dir>.endpoint.json for other sessions on the same checkout.
// Usage: node jdtnav.cjs <socket path, or tcp> <repo> <jdtls launcher> <lombok jar or ''> <index dir>
// POST {op: 'def' | 'type' | 'refs', file, line, cols: number[]}: paths absolute, line/col 1-based.
// Until jdtls has imported the projects it answers {indexing: true}, and the mod's own rules answer meanwhile.
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { spawn, spawnSync } = require('child_process')
const { pathToFileURL, fileURLToPath } = require('url')

// `--reap <helper pid> <server pid>`: the watcher below, not a helper.
if (process.argv[2] === '--reap') reap(Number(process.argv[3]), Number(process.argv[4]))
const [socket, repo, launcher, lombok, dataDir] = process.argv.slice(2)
if (socket !== '--reap') main()

/**
 * Windows ends a killed process at once, so a helper that is killed runs no cleanup and jdtls (cmd, python, java)
 * would live on. A small detached watcher ends jdtls's process tree as soon as the helper is gone, however it went.
 */
function reap(helperPid, serverPid) {
  const killTree = pid => spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  setInterval(() => {
    if (isAlive(helperPid)) return
    killTree(serverPid)
    // The shell (cmd) often dies with the helper; python and java live on, still naming it as their parent.
    const orphans = spawnSync('powershell', ['-NoProfile', '-c', `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${serverPid}").ProcessId`], { encoding: 'utf8', windowsHide: true })
    for (const pid of String(orphans.stdout || '').split(/\s+/).filter(Boolean)) killTree(pid)
    process.exit(0)
  }, 2000)
}

// One helper per checkout: the first to create the lock file (atomically) owns it; a lock whose owner is gone is taken over.
function main() {
  // Beside the index folder, which is per checkout too: on Windows the socket is a named pipe, not a file.
  const lock = `${dataDir}.lock`
  fs.mkdirSync(path.dirname(dataDir), { recursive: true })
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
// Windows installs jdtls as `jdtls.bat`, which only a shell can start; killing that shell would leave java running,
// so the whole tree is ended.
const isWindowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(launcher)
const server = isWindowsScript
  ? spawn([launcher, ...args].map(a => `"${a}"`).join(' '), { cwd: repo, stdio: ['pipe', 'pipe', 'ignore'], shell: true, windowsHide: true })
  : spawn(launcher, args, { cwd: repo, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
const stopServer = () => {
  if (process.platform === 'win32' && server.pid) spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  else server.kill()
}
server.on('exit', () => process.exit(0))
if (process.platform === 'win32' && server.pid) {
  spawn(process.execPath, [__filename, '--reap', String(process.pid), String(server.pid)], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => (stopServer(), process.exit(0)))
process.on('exit', stopServer)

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

const token = crypto.randomBytes(16).toString('hex')
const isTcp = socket === 'tcp'
const endpointFile = `${dataDir}.endpoint.json`
if (!isTcp) {
  try {
    fs.unlinkSync(socket)
  } catch {}
}
const httpServer = http
  .createServer((req, res) => {
    // Only the mod (this session's or another's, through the endpoint file) knows the token.
    if (req.headers['x-change-review-token'] !== token) {
      res.statusCode = 403
      return res.end()
    }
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
const onListening = () => {
  const port = isTcp ? httpServer.address().port : undefined
  // Where another session on this checkout finds this helper; removed when it ends.
  fs.writeFileSync(endpointFile, JSON.stringify(isTcp ? { port, token, pid: process.pid } : { socket, token, pid: process.pid }))
  process.on('exit', () => {
    try {
      if (JSON.parse(fs.readFileSync(endpointFile, 'utf8')).pid === process.pid) fs.unlinkSync(endpointFile)
    } catch {}
  })
  console.log(isTcp ? `READY ${token} ${port}` : `READY ${token}`)
}
if (isTcp) httpServer.listen(0, '127.0.0.1', onListening)
else httpServer.listen(socket, onListening)

// The mod ends the spawn when it unloads; if the parent dies without that, the helper and jdtls leave too.
// Unix re-parents an orphan (ppid changes); Windows does not, so the parent is also checked for being alive.
const parent = process.ppid
setInterval(() => {
  if (process.ppid !== parent || !isAlive(parent)) {
    stopServer()
    process.exit(0)
  }
}, 5000).unref()
}
