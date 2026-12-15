// Talks to the code helpers, each started once per checkout and asked over a Unix socket (127.0.0.1 on Windows), with a token: tsnav.cjs (the repo's own
// TypeScript) for TS/JS, jdtnav.cjs (jdtls, rooted at that checkout only) for Java.

import type { EngineInterface } from 'claude-code'

import { host, lf, socketPath, toSlash, which } from './host'

type Engine = EngineInterface

export type TsPlace = { path: string; line: number; col: number; text: string; isDefinition: boolean; inLib: boolean }
type Service = { endpoint: Endpoint | null; ready: Promise<boolean>; stop?: () => void }

type Kind = 'ts' | 'java'
const services = new Map<string, Service>()
const kindOf = (file: string): Kind | null => (/\.(tsx?|jsx?|mts|cts|mjs|cjs)$/.test(file) ? 'ts' : /\.java$/.test(file) ? 'java' : null)

async function exists($: Engine, path: string) {
  return $.fs.exists(path).catch(() => false)
}

/** Where to load `typescript` from: the repo itself, else the clone a PR worktree belongs to; '' when neither has it. */
async function typescriptHome($: Engine, repo: string): Promise<string> {
  if (await exists($, `${repo}/node_modules/typescript/package.json`)) return repo
  const common = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, timeoutMs: 10000 }).catch(() => null)
  const clone = common?.exitCode === 0 ? toSlash(lf(common.stdout).trim()).replace(/\/\.git$/, '') : ''
  return clone && (await exists($, `${clone}/node_modules/typescript/package.json`)) ? clone : ''
}

/** jdtls, the newest Lombok in the local Maven repo, and a per-checkout index folder; null when jdtls is not installed. */
async function javaArgs($: Engine, repo: string): Promise<string[] | null> {
  const h = await host($)
  const launcher = await which($, 'jdtls')
  if (!launcher) return null
  // Each version is a folder holding lombok-<version>.jar; the newest wins, compared number by number.
  const lombokDir = h.home ? `${h.home}/.m2/repository/org/projectlombok/lombok` : ''
  const versions = lombokDir ? await $.fs.list(lombokDir).catch(() => []) : []
  const version = (v: string) => (/^[\d.]+/.exec(v)?.[0] ?? '0').split('.').map(Number)
  const newer = (a: string, b: string) => {
    const [x, y] = [version(a), version(b)]
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
    return false
  }
  const names = versions.filter(v => v.kind === 'dir' || v.isLink).map(v => v.name).filter(v => /^\d/.test(v))
  let lombok = ''
  for (const v of [...names].sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0))) {
    const jar = `${lombokDir}/${v}/lombok-${v}.jar`
    if (await $.fs.exists(jar).catch(() => false)) {
      lombok = jar
      break
    }
  }
  // One index per checkout, in the plugin's data folder: the folder's name plus a hash of the whole path.
  const cache = h.data || (h.home ? `${h.home}/.claude/change-review` : '')
  if (!cache) return null
  const base = repo.slice(repo.lastIndexOf('/') + 1).replace(/[^\w.-]+/g, '_')
  return [launcher, lombok, `${cache}/jdtls/${base}-${shortHash(repo)}`]
}

/** A short stable name for a checkout (socket paths are limited to about 100 characters). */
const shortHash = (text: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16).padStart(8, '0')
}

/** Where a helper answers: a Unix socket, or on Windows a port on 127.0.0.1; and the token it wants on every request. */
type Endpoint = { socketPath?: string; port?: number; token: string }

function post($: Engine, at: Endpoint, body: string) {
  const url = at.port ? `http://127.0.0.1:${at.port}/` : 'http://helper/'
  return $.http.fetch(url, { method: 'POST', body, headers: { 'x-change-review-token': at.token }, ...(at.socketPath ? { socketPath: at.socketPath } : {}) })
}

async function ping($: Engine, at: Endpoint) {
  const res = await post($, at, '{"op":"ping"}').catch(() => null)
  return !!res?.ok
}

/** The address a helper printed: `READY <token>` on a socket, `READY <token> <port>` on 127.0.0.1. */
export function readyEndpoint(text: string, socket: string): Endpoint | null {
  const m = /READY ([0-9a-f]{16,})(?: (\d+))?/.exec(text)
  if (!m?.[1]) return null
  return m[2] ? { port: Number(m[2]), token: m[1] } : { socketPath: socket, token: m[1] }
}

/** The Java helper another session started for this checkout, as its endpoint file names it; null when none answers. */
async function sharedJava($: Engine, indexDir: string): Promise<Endpoint | null> {
  const raw = await $.fs.read(`${indexDir}.endpoint.json`).catch(() => '')
  try {
    const e = JSON.parse(raw) as { socket?: string; port?: number; token?: string }
    const at: Endpoint | null = e.token ? (e.port ? { port: e.port, token: e.token } : e.socket ? { socketPath: e.socket, token: e.token } : null) : null
    return at && (await ping($, at)) ? at : null
  } catch {
    return null
  }
}

function start($: Engine, repo: string, kind: Kind): Service {
  let ready: (ok: boolean) => void = () => undefined
  const service: Service = { endpoint: null, ready: new Promise<boolean>(r => (ready = r)) }
  void (async () => {
    const h = await host($).catch(() => null)
    const extra = kind === 'ts' ? [await typescriptHome($, repo)] : await javaArgs($, repo)
    // The full path: Windows starts no `node` by bare name without a shell, and a GUI app's PATH may lack it.
    const node = (await which($, 'node').catch(() => '')) || 'node'
    if (!h || !extra || !extra[0] || !h.root) return ready(false)
    // One jdtls per checkout for every session: its index folder is locked, and two would double the load.
    // A session finding one already answering for this checkout uses it instead of starting another.
    const indexDir = kind === 'java' ? (extra[2] ?? '') : ''
    if (indexDir) {
      const shared = await sharedJava($, indexDir)
      if (shared) {
        service.endpoint = shared
        return ready(true)
      }
    }
    const socket = socketPath(h, kind, shortHash(repo), kind === 'java')
    let isUnusable = false
    let timer: { cancel?: () => void } | undefined
    try {
      timer = $.clock.after(30000, () => ready(false)) as unknown as { cancel?: () => void }
    } catch {
      // No clock here: the helper's own READY or exit still settles it.
    }
    try {
      const script = kind === 'ts' ? 'tsnav.cjs' : 'jdtnav.cjs'
      const child = $.process.spawn({ argv: [node, `${h.root}/hooks/${script}`, socket, repo, ...extra], cwd: repo })
      // Ending the loop ends the helper: a service that is dropped stops its own helper, so none are left behind.
      service.stop = () => void (child as unknown as { return?: (v?: unknown) => unknown }).return?.(undefined)
      for await (const piece of child) {
        if (!('text' in piece)) continue
        const at = readyEndpoint(piece.text, socket)
        if (at) {
          service.endpoint = at
          timer?.cancel?.()
          ready(true)
        }
        if (piece.text.includes('NO_TYPESCRIPT')) {
          isUnusable = true
          ready(false)
        }
        if (piece.text.includes('SHARED') && indexDir) {
          // Another session's helper holds this checkout and may still be starting: wait for its endpoint.
          let at2 = await sharedJava($, indexDir)
          for (let i = 0; i < 20 && !at2; i++) {
            await $.clock.sleep(500).catch(() => undefined)
            at2 = await sharedJava($, indexDir)
          }
          service.endpoint = at2
          ready(!!at2)
        }
      }
    } catch {
      // node missing or the helper failed: the heuristics answer instead.
    }
    ready(false)
    // A repo whose TypeScript the helper can't use (none, or TypeScript 7+) keeps its answer for the session, so a
    // click doesn't start the helper again; any other end lets the next question start one afresh.
    if (!isUnusable && services.get(`${kind}:${repo}`) === service) services.delete(`${kind}:${repo}`)
  })()
  return service
}

function serviceFor($: Engine, repo: string, kind: Kind) {
  const key = `${kind}:${repo}`
  const service = services.get(key) ?? start($, repo, kind)
  services.set(key, service)
  return service
}

/** Starts indexing a checkout's Java ahead of the first question: a review calls it for repos whose changes hold Java. */
export function warmJava($: Engine, repo: string) {
  serviceFor($, repo, 'java')
}

/** Asks the file's helper; null when there is none for its language, it is still indexing, or it does not answer in time. */
export async function askTs<T>($: Engine, repo: string, query: { op: string; file: string; line?: number; cols?: number[] }): Promise<T | null> {
  const kind = kindOf(query.file)
  if (!kind) return null
  const service = serviceFor($, repo, kind)
  if (!(await service.ready) || !service.endpoint) return null
  const res = await post($, service.endpoint, JSON.stringify(query)).catch(() => null)
  if (!res?.ok) {
    // Gone or unreachable (another session's shared helper ended, or a policy refuses the address): stop this one's
    // own helper and let the next question start or find one afresh.
    if (services.get(`${kind}:${repo}`) === service) {
      services.delete(`${kind}:${repo}`)
      service.stop?.()
    }
    return null
  }
  try {
    const out = JSON.parse(res.text) as T & { error?: string; indexing?: boolean }
    return out.error || out.indexing ? null : out
  } catch {
    return null
  }
}

/** Definitions (or type definitions, or references) for several columns of one line, one list per column. */
export async function tsPlaces($: Engine, repo: string, op: 'def' | 'type' | 'refs', file: string, line: number, cols: number[]): Promise<TsPlace[][] | null> {
  const out = await askTs<{ results: TsPlace[][] }>($, repo, { op, file, line, cols })
  return out?.results ?? null
}

/** The compiler's colour class of every token, by line: [col, length, kind] runs. */
export async function tsColors($: Engine, repo: string, file: string): Promise<Record<string, [number, number, string][]> | null> {
  const out = await askTs<{ lines: Record<string, [number, number, string][]> }>($, repo, { op: 'classify', file })
  return out?.lines ?? null
}
