import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Chooser, Definition, DiffMode, DiffView, Draft, FileChange, Finding, Layout, Pick, Place, PrInfo, Repo, RepoGroup, ReviewComment, Selected, SetupView, Side, Stop, Thread } from '../types'
import { checkout, postReview, removeCheckout, resolvePrs, setViewed, threads as prThreads, viewed as prViewed } from './pr'
import type { ReviewEvent } from './pr'
import { declaredHere, declaredType, findUsages, KEYWORDS as KEYWORD_SET, langOf, parseLocations, resolveDefinition, resolveType, tokenize } from './definition'
import type { Token } from './definition'
import { tsColors, tsPlaces, warmJava } from './tsclient'
import { infraDeclaredSpan, infraKind, tokenizeInfra } from './infra'
import { checkTools, detectStacks, installAsk, NO_SETUP, STACKS } from './setup'
import { lf, toSlash } from './host'
import type { SetupState, StackId, Tool, Tools } from './setup'
import type { TsPlace } from './tsclient'
import type { DefIO } from './definition'
import {
  asContext, climbsOut, clip, definitionPatterns, diffLines, perRepoInTurn, localDeclaration, firstChangeIndex, fitWindow, formatReview, parseLocation, parseNameStatus, parseStatus, symbolsIn, toHunks, toRows,
  toSplit, toTree,
} from './diff'
import type { Cell, Row, SplitRow } from './diff'

type Engine = EngineInterface

const PANE = 'change-review'
const COMMAND = 'changes'
const FINDINGS_ASK =
  'Show the findings of the code review from earlier in this session in the Changes pane: call mcp__change-review__show_review_findings (load it with ToolSearch if it is deferred) with each finding on its file and line, and pr set to the pull request\'s link if the review was of one, or to the ticket key if it covered a ticket\'s PRs. Only that, no new review.'
const FINDINGS_RULE =
  'After any code review, whichever skill or method ran it, also call mcp__change-review__show_review_findings (load it with ToolSearch if it is deferred) with each finding on its file and line, and pr set to the pull request\'s link if you reviewed one, or to the ticket key if you reviewed a ticket\'s PRs, so it shows in the Changes pane. Skip this when the findings already went through ReportFindings.'
// More repos than this start folded in the file list.
const OPEN_REPOS = 5
// Candidates or usages listed under a line at most; the rest are counted.
const CHOOSER_MAX = 40
const NO_FILE: Selected = { repo: '', file: '' }
const NO_DRAFT: Draft = { side: 'new', line: 0, code: '' }
const NO_PICK: Pick = { side: 'new', line: 0, text: '', isResolving: false, found: [], declared: [], word: '' }

const listed = atom({ plugin: 'change-review', key: 'listed' } as const, [] as Repo[], { shape: 'listed-1' })
const groups = atom({ plugin: 'change-review', key: 'groups' } as const, [] as RepoGroup[], { shape: 'groups-1' })
const collapsed = atom({ plugin: 'change-review', key: 'collapsed' } as const, [])
const selected = atom({ plugin: 'change-review', key: 'selected' } as const, NO_FILE, { shape: 'selected-1' })
const mode = atom({ plugin: 'change-review', key: 'mode' } as const, 'head' as DiffMode)
const layout = atom({ plugin: 'change-review', key: 'layout' } as const, 'split' as Layout)
const onlyClaude = atom({ plugin: 'change-review', key: 'onlyClaude' } as const, false)
const hideList = atom({ plugin: 'change-review', key: 'hideList' } as const, false)
const wholeFile = atom({ plugin: 'change-review', key: 'wholeFile' } as const, false)
const message = atom({ plugin: 'change-review', key: 'message' } as const, '')
const diff = atom({ plugin: 'change-review', key: 'diff' } as const, { kind: 'empty' } as DiffView)
const diffTop = atom({ plugin: 'change-review', key: 'diffTop' } as const, 0)
const listTop = atom({ plugin: 'change-review', key: 'listTop' } as const, 0)
const touched = atom({ plugin: 'change-review', key: 'touched' } as const, [])
const reviewed = atom({ plugin: 'change-review', key: 'reviewed' } as const, [])
const changedRepos = atom({ plugin: 'change-review', key: 'changedRepos' } as const, [])
const scope = atom({ plugin: 'change-review', key: 'scope' } as const, 'session' as 'session' | 'folder' | 'pr')
const comments = atom({ plugin: 'change-review', key: 'comments' } as const, [] as ReviewComment[], { shape: 'comments-1' })
const draft = atom({ plugin: 'change-review', key: 'draft' } as const, NO_DRAFT, { shape: 'draft-1' })
const pick = atom({ plugin: 'change-review', key: 'pick' } as const, NO_PICK, { shape: 'pick-4' })
const peek = atom({ plugin: 'change-review', key: 'peek' } as const, NO_FILE, { shape: 'peek-1' })
const trail = atom({ plugin: 'change-review', key: 'trail' } as const, [] as Stop[], { shape: 'trail-3' })
const landed = atom({ plugin: 'change-review', key: 'landed' } as const, 0)
const landedVia = atom({ plugin: 'change-review', key: 'landedVia' } as const, '')
const threads = atom({ plugin: 'change-review', key: 'threads' } as const, [] as Thread[], { shape: 'threads-1' })
const findings = atom({ plugin: 'change-review', key: 'findings' } as const, [] as Finding[], { shape: 'findings-1' })
const pendingFindings = atom({ plugin: 'change-review', key: 'pendingFindings' } as const, [] as Record<string, unknown>[])
const reviewPr = atom({ plugin: 'change-review', key: 'reviewPr' } as const, '')
// Setup: the saved choices (from $.store), this machine's tools, and the card while it is open with its ticked stacks.
const setupView = atom({ plugin: 'change-review', key: 'setup' } as const, { state: NO_SETUP, tools: null, isOpen: false, picked: [] } as SetupView, { shape: 'setup-1' })
const reviewUnshown = atom({ plugin: 'change-review', key: 'reviewUnshown' } as const, false)
const isPosting = atom({ plugin: 'change-review', key: 'isPosting' } as const, false)
const reviewEvent = atom({ plugin: 'change-review', key: 'reviewEvent' } as const, 'COMMENT' as ReviewEvent)
const looking = atom({ plugin: 'change-review', key: 'looking' } as const, '')
const NO_CHOOSER: Chooser = { title: '', items: [], side: 'new', line: 0 }
// The compiler's colours of the open file, when its repo has TypeScript: [col, length, kind] runs by line.
const colors = atom({ plugin: 'change-review', key: 'colors' } as const, { at: '', lines: {} as Record<string, [number, number, string][]> }, { shape: 'colors-1' })
const chooser = atom({ plugin: 'change-review', key: 'chooser' } as const, NO_CHOOSER, { shape: 'chooser-1' })

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])
// A line whose only change is its line end (CRLF against LF) is no change here.
const diffArgs = (isWhole: boolean) => ['diff', '--no-color', '--no-ext-diff', '--ignore-cr-at-eol', isWhole ? '-U1000000' : '-U3']

// --- paths and git ---------------------------------------------------------

const join = (a: string, b: string) => `${toSlash(a).replace(/\/$/, '')}/${b.replace(/^\/+/, '')}`
const baseName = (p: string) => toSlash(p).split('/').pop() || p
const isAbsolute = (p: string) => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)

/** Git, its output with Windows line ends read as `\n` (a file committed with CRLF shows `\r` in its diff). */
async function git($: Engine, cwd: string, args: string[]) {
  const r = await $.process.run(['git', '--no-pager', ...args], { cwd, timeoutMs: 20000 })
  return { ...r, stdout: lf(r.stdout), stderr: lf(r.stderr) }
}

/** A file's text with Windows line ends read as `\n`; null when it can't be read. */
const readText = ($: Engine, path: string) => $.fs.read(path).then(lf, () => null)

async function topLevel($: Engine, dir: string) {
  const r = await git($, dir, ['rev-parse', '--show-toplevel']).catch(() => null)
  return r && r.exitCode === 0 ? toSlash(r.stdout.trim()) : ''
}

/** The repo the folder is in, then every child folder that is a repo. */
async function discover($: Engine, dir: string): Promise<Repo[]> {
  const found: Repo[] = []
  const own = await topLevel($, dir)
  if (own) found.push({ name: baseName(own), path: own })
  const entries = await $.fs.list(dir).catch(() => [])
  const dirs = entries.filter(one => one.kind === 'dir' && !one.name.startsWith('.'))
  const hasGit = await Promise.all(dirs.map(one => $.fs.exists(join(join(dir, one.name), '.git')).catch(() => false)))
  dirs.forEach((one, i) => {
    const path = join(dir, one.name)
    if (hasGit[i] && path !== own) found.push({ name: one.name, path })
  })
  return found
}

async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += 16) out.push(...(await Promise.all(items.slice(i, i + 16).map(fn))))
  return out
}

async function findBase($: Engine, cwd: string, pr?: PrInfo) {
  if (pr) {
    const mb = await git($, cwd, ['merge-base', 'HEAD', pr.baseSha])
    return mb.exitCode === 0 ? { ref: `origin/${pr.base}`, sha: mb.stdout.trim() } : null
  }
  const head = await git($, cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  const candidates = [head.exitCode === 0 ? head.stdout.trim() : '', 'origin/main', 'origin/master', 'main', 'master'].filter(Boolean)
  for (const name of candidates) {
    const mb = await git($, cwd, ['merge-base', 'HEAD', name])
    if (mb.exitCode === 0) return { ref: name, sha: mb.stdout.trim() }
  }
  return null
}

/**
 * Drops modified files whose only change is their line ends (a CRLF editor on an LF repo, or back). `--numstat` with
 * `--ignore-cr-at-eol` leaves such a file out, while a mode-only or binary change stays in. When git can't say, all stay.
 */
async function withoutLineEndOnly($: Engine, cwd: string, files: FileChange[], range: string[]) {
  if (!files.some(f => f.status === 'M')) return files
  const r = await git($, cwd, ['diff', '--ignore-cr-at-eol', '--numstat', '-z', ...range]).catch(() => null)
  if (!r || r.exitCode !== 0) return files
  const changed = new Set(r.stdout.split('\0').map(entry => /^(?:\d+|-)\t(?:\d+|-)\t(.+)$/.exec(entry)?.[1]).filter((p): p is string => !!p))
  return files.filter(f => f.status !== 'M' || changed.has(f.path))
}

async function listRepo($: Engine, one: Repo, current: DiffMode): Promise<RepoGroup> {
  const group = (files: FileChange[], label: string, error = ''): RepoGroup => ({ ...one, files, label, error })
  try {
    if (current === 'head' && !one.pr) {
      const [r, branch] = await Promise.all([git($, one.path, ['status', '--porcelain=v1', '-uall', '-z']), git($, one.path, ['branch', '--show-current'])])
      if (r.exitCode !== 0) return group([], '', r.stderr.trim() || 'git status failed')
      return group(await withoutLineEndOnly($, one.path, parseStatus(r.stdout), ['HEAD']), branch.stdout.trim() || 'detached HEAD')
    }
    const base = await findBase($, one.path, one.pr)
    if (!base) return group([], '', one.pr ? `The base commit of #${one.pr.number} is missing; press Refresh.` : 'No base branch (tried origin/HEAD, origin/main, origin/master, main, master).')
    const r = await git($, one.path, ['diff', '--name-status', '-z', '-M', base.sha, 'HEAD'])
    if (r.exitCode !== 0) return group([], '', r.stderr.trim() || 'git diff failed')
    const files = await withoutLineEndOnly($, one.path, parseNameStatus(r.stdout), [base.sha, 'HEAD'])
    return group(files, one.pr ? one.pr.title : `since ${base.ref} ${base.sha.slice(0, 7)}`)
  } catch (err) {
    return group([], '', String(err))
  }
}

async function fileDiff($: Engine, cwd: string, current: DiffMode, change: FileChange, isWhole: boolean, pr?: PrInfo): Promise<DiffView> {
  const DIFF = diffArgs(isWhole)
  const paths = change.from ? ['--', change.from, change.path] : ['--', change.path]
  let out: string
  if (current === 'base' || pr) {
    const base = await findBase($, cwd, pr)
    if (!base) return { kind: 'text', text: 'No base branch found.' }
    out = (await git($, cwd, [...DIFF, '-M', base.sha, 'HEAD', ...paths])).stdout
  } else if (change.status === '?') {
    out = (await git($, cwd, [...DIFF, '--no-index', '--', '/dev/null', change.path])).stdout
  } else {
    const vsHead = await git($, cwd, [...DIFF, '-M', 'HEAD', ...paths])
    out = vsHead.exitCode === 0 ? vsHead.stdout : (await git($, cwd, [...DIFF, '--cached', ...paths])).stdout + '\n' + (await git($, cwd, [...DIFF, ...paths])).stdout
  }
  const hunks = toHunks(out)
  if (hunks.length) return { kind: 'hunks', hunks }
  return { kind: 'text', text: /^Binary files/m.test(out) ? 'Binary file.' : 'No textual changes (only the line endings, file mode or name changed).' }
}

// --- actions ---------------------------------------------------------------

const rootOfDir = new Map<string, string>()

const NOT_EDITED = "Claude hasn't edited a repo in this session yet; showing this session's repo."

/** The pane's note for the repos Claude changed; `withOwn` when the session's own repo is listed though Claude left it alone. */
export function sessionNote(count: number, withOwn = false) {
  const changed = `${count} repo${count === 1 ? '' : 's'} changed in this session.`
  return withOwn ? `${changed} Also showing this session's repo.` : changed
}

/** Adds the repo an edited file is in to this session's changed repos, and to the pane while it lists them. */
async function noteRepo($: Engine, path: string) {
  const dir = path.slice(0, path.lastIndexOf('/')) || '/'
  let root = rootOfDir.get(dir)
  if (root === undefined) {
    root = await topLevel($, dir)
    rootOfDir.set(dir, root)
  }
  if (!root || (await read($, changedRepos)).includes(root)) return
  await update($, changedRepos, list => (list.includes(root) ? list : [...list, root]))
  if ((await read($, scope)) !== 'session') return
  await update($, listed, list => (list.some(one => one.path === root) ? list : [...list, { name: baseName(root), path: root }]))
  const shown = await read($, listed)
  // The note said Claude had edited nothing, or counted fewer repos: it follows the edit.
  const changed = await read($, changedRepos)
  const withOwn = shown.some(one => !changed.includes(one.path))
  await update($, message, now => (now === NOT_EDITED || /^\d+ repos? changed in this session\./.test(now) ? sessionNote(changed.length, withOwn) : now))
}

// Loads overlap (quick clicks, a refresh after an edit), so only the newest may write.
let listTicket = 0
let diffTicket = 0

async function loadDiff($: Engine, keepPlace: boolean) {
  const ticket = ++diffTicket
  const [at, current, all, isWhole]: [Selected, DiffMode, RepoGroup[], boolean] = await Promise.all([read($, selected), read($, mode), read($, groups), read($, wholeFile)])
  const owner = all.find(g => g.path === at.repo)
  const change = owner?.files.find(f => f.path === at.file)
  if (!keepPlace) {
    await update($, diffTop, () => 0)
    await update($, draft, () => NO_DRAFT)
    await update($, pick, () => NO_PICK)
    await update($, landed, () => 0)
    await update($, landedVia, () => '')
  }
  const peeked = await read($, peek)
  if (!change && peeked.file && peeked.repo === at.repo && peeked.file === at.file) {
    const text = await readText($, join(at.repo, at.file))
    const shown: DiffView = text === null ? { kind: 'text', text: 'Could not read the file.' } : { kind: 'hunks', hunks: asContext(text) }
    if (ticket === diffTicket) await update($, diff, () => shown)
    void loadColors($, at, shown)
    return
  }
  if (!change) {
    if (ticket === diffTicket) await update($, diff, () => ({ kind: 'empty' }) as DiffView)
    return
  }
  const view = await fileDiff($, at.repo, current, change, isWhole, owner?.pr).catch(err => ({ kind: 'text', text: `Could not load the diff: ${String(err)}` }) as DiffView)
  if (ticket !== diffTicket) return
  await update($, diff, () => view)
  if (!keepPlace && isWhole) await jumpToChange($)
  void loadColors($, at, view)
}

/** A short fingerprint of what a view shows, so colours worked out for one version of a file are never laid on another. */
export function viewSig(view: DiffView) {
  const text = view.kind === 'hunks' ? view.hunks.join('\n') : view.kind === 'text' ? view.text : ''
  let hash = 5381
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  return `${text.length}.${(hash >>> 0).toString(36)}`
}
const colorKey = (at: Selected, view: DiffView) => `${at.repo}::${at.file}::${viewSig(view)}`

/** Asks the repo's TypeScript for the open file's colours; other files keep the line tokenizer's. */
async function loadColors($: Engine, at: Selected, view: DiffView) {
  const key = colorKey(at, view)
  if ((await read($, colors)).at === key) return
  const lines = await tsColors($, at.repo, join(at.repo, at.file)).catch(() => null)
  const now = await read($, selected)
  // No answer (the helper still starting, or unreachable) is not kept under the file: the next look asks again.
  if (now.repo === at.repo && now.file === at.file) await update($, colors, () => ({ at: lines ? key : '', lines: lines ?? {} }))
}

/** Rows of the open diff as the code area lays them out. */
const layoutRows = (view: DiffView, current: Layout) => {
  if (view.kind !== 'hunks') return []
  const rows = toRows(view.hunks)
  return current === 'split' ? toSplit(rows) : rows
}

/** Scrolls the code area so the row a few lines above `index` is at the top. */
const scrollToRow = ($: Engine, index: number, above = 3) => update($, diffTop, () => Math.max(0, index - above))

// The line a Go to or Back still has to show. The drawn window starts a few lines above it, and the pane is scrolled
// to the window's first line: the target then sits at a fixed place whatever wraps above it (scrolling to the target
// itself depended on the surface's measure of every row above, which shifts as long lines wrap).
let wanted: { side: Side; no: number; key: string } | null = null
const CONTEXT_ABOVE = 8

async function scrollToWanted($: Engine) {
  const want = wanted
  if (!want?.key) return
  const r = await $.ui.scroll({ to: { key: want.key }, in: PANE, block: 'start' }).catch((err: unknown) => ({ deny: `threw ${String(err)}` }))
  if (!('deny' in r) && wanted === want) wanted = null
}

/** Shows line `no` near the top of the code: the render drawing it scrolls there, retried a few seconds if that render is slow. */
async function reveal($: Engine, no: number, side: Side = 'new') {
  const want = { side, no, key: '' }
  wanted = want
  for (let i = 0; i < 20 && wanted === want; i++) {
    await $.clock.sleep(250).catch(() => undefined)
    await scrollToWanted($)
  }
  if (wanted === want) wanted = null
}

/** The row index of line `no` on `side` in the open view, -1 when it is not there. */
async function rowOfLine($: Engine, side: Side, no: number) {
  const [view, current]: [DiffView, Layout] = await Promise.all([read($, diff), read($, layout)])
  return layoutRows(view, current).findIndex(r =>
    r.kind === 'line' ? r.side === side && r.cell.no === no : r.kind === 'pair' ? (side === 'old' ? r.left?.no === no && r.left.type === 'del' : r.right?.no === no) : false,
  )
}

/** In the whole-file view, scrolls to the first change. */
async function jumpToChange($: Engine) {
  const [view, current, isWhole]: [DiffView, Layout, boolean] = await Promise.all([read($, diff), read($, layout), read($, wholeFile)])
  if (view.kind !== 'hunks') return
  await scrollToRow($, isWhole ? firstChangeIndex(layoutRows(view, current)) : 0)
}

async function select($: Engine, repo: string, file: string) {
  await update($, selected, () => ({ repo, file }))
  // Unfold the repo and every folder on the way to the file.
  await update($, collapsed, list => list.filter(k => k !== repo && !(k.startsWith(`${repo}::`) && file.startsWith(`${k.slice(repo.length + 2)}/`))))
  await loadDiff($, false)
}

/** The first unticked file after this one in the tree's order, wrapping round; Claude's-edits filter applied. */
async function nextUnreviewed($: Engine, repo: string, file: string) {
  const [all, isOnly, edited, done]: [RepoGroup[], boolean, string[], string[]] = await Promise.all([
    read($, groups), read($, onlyClaude), read($, touched), read($, reviewed),
  ])
  const order = all.flatMap(g =>
    toTree(g.files.filter(f => !isOnly || edited.includes(join(g.path, f.path))), new Set())
      .flatMap(r => (r.kind === 'file' ? [{ repo: g.path, file: r.change.path }] : [])),
  )
  const i = order.findIndex(o => o.repo === repo && o.file === file)
  return [...order.slice(i + 1), ...order.slice(0, Math.max(i, 0))].find(o => !done.includes(join(o.repo, o.file)))
}

let pickTicket = 0

/** Opens the line's chips: every name on it is looked up first, and only those with a definition elsewhere get a chip. */
async function pickLine($: Engine, side: Side, line: number, word?: { name: string; col: number }) {
  const ticket = ++pickTicket
  const [view, at]: [DiffView, Selected] = await Promise.all([read($, diff), read($, selected)])
  const row = view.kind === 'hunks' ? toRows(view.hunks).find(r => r.kind === 'line' && r.side === side && r.cell.no === line) : undefined
  if (row?.kind !== 'line') return update($, pick, () => NO_PICK)
  const from: Pick = { side, line, text: row.cell.text, isResolving: true, found: [], declared: [], word: word?.name ?? '', ...(word ? { wordCol: word.col } : {}) }
  await update($, pick, () => from)
  await update($, chooser, () => NO_CHOOSER)
  const here = join(at.repo, at.file)
  const cache = new Map<string, unknown>()
  // As in an IDE: a name declared on this line offers its usages; a name used here offers its definition (and a variable its type).
  const lang = langOf(at.file)
  const names = word ? [word] : symbolsIn(from.text, 12)
  const fromTs = side === 'new' ? await fromTypeScript($, at, line, names).catch(() => null) : null
  const span = infraKind(at.file) ? await infraDeclaredSpan(defIO($), at.repo, at.file, line, from.text).catch(() => null) : null
  const declared =
    fromTs?.declared ??
    (infraKind(at.file)
      ? names.filter(s => span && s.col >= span[0] && s.col <= span[1]).map(s => s.name)
      : names.filter(s => declaredHere(lang, from.text, s.name, s.col)).map(s => s.name))
  const looked = fromTs ? fromTs.found : await Promise.all(names.filter(s => !declared.includes(s.name)).map(s => findDefinition($, s.name, at, from, cache, s.col).catch(() => null)))
  const found = looked.filter((d): d is Definition => !!d && !(d.path === here && d.line === line))
  if (ticket === pickTicket) await update($, pick, now => (now.line === line && now.side === side ? { ...now, isResolving: false, found, declared } : now))
}

const toPlace = (p: TsPlace): Place => ({ path: toSlash(p.path), line: p.line, text: p.text })

/**
 * The repo's own TypeScript on one line, as VS Code answers: a name whose definition is itself is declared here;
 * the others get their definition, and a value its type's declaration. Null when the repo has no TypeScript.
 */
async function fromTypeScript($: Engine, at: Selected, line: number, names: { name: string; col: number }[]): Promise<{ declared: string[]; found: Definition[] } | null> {
  if (!names.length) return null
  const file = join(at.repo, at.file)
  const defs = await tsPlaces($, at.repo, 'def', file, line, names.map(n => n.col))
  if (!defs) return null
  const isSelf = (p: TsPlace, col: number) => toSlash(p.path) === file && p.line === line && p.col === col
  const declared = names.filter((n, i) => (defs[i] ?? []).some(p => isSelf(p, n.col))).map(n => n.name)
  const used = names.filter((n, i) => !declared.includes(n.name) && (defs[i] ?? []).length)
  const types = await tsPlaces($, at.repo, 'type', file, line, used.map(n => n.col))
  const found = used.map((n, k) => {
    const list = defs[names.indexOf(n)] ?? []
    const first = list[0] as TsPlace
    const t = (types?.[k] ?? []).find(p => !p.inLib && !(toSlash(p.path) === toSlash(first.path) && p.line === first.line))
    const typeName = t ? (/(?:class|interface|type|enum|record)\s+([A-Za-z_$][\w$]*)/.exec(t.text)?.[1] ?? '') : ''
    return {
      name: n.name,
      path: toSlash(first.path),
      line: first.line,
      via: at.file.endsWith('.java') ? 'Java index' : 'TypeScript',
      choices: list.length > 1 ? list.map(toPlace) : [],
      typeDef: t && typeName && !/^[A-Z]/.test(n.name) ? { ...toPlace(t), typeName } : undefined,
    }
  })
  return { declared, found }
}

/** File access for the definition lookup, through the engine. */
function defIO($: Engine): DefIO {
  return {
    read: async path => (await readText($, path)) ?? '',
    exists: path => $.fs.exists(path).catch(() => false),
    grepWord: async (repo, name) => {
      const r = await git($, repo, ['grep', '-n', '-I', '-w', '-F', '-e', name, '--', '.']).catch(() => null)
      return (r?.exitCode === 0 ? r.stdout : '').split('\n').flatMap(l => {
        const m = /^([^:]+):(\d+):(.*)$/.exec(l)
        return m ? [{ file: m[1] ?? '', line: Number(m[2]), text: m[3] ?? '' }] : []
      })
    },
    files: async repo => ((await git($, repo, ['ls-files']).catch(() => null))?.stdout ?? '').split('\n').filter(Boolean),
  }
}

/** Where `name` on a line is defined: the language server's answer when one is installed, else imports, the receiver's type and ranked declarations. */
/**
 * Where `name` sits on the picked line: the clicked column when that word was clicked, else its first whole-word
 * match. On `region = var.region` the two differ, and only the clicked one has a definition.
 */
function columnOf(from: Pick, name: string, given?: number) {
  if (given) return given
  if (from.word === name && from.wordCol) return from.wordCol
  return from.text.search(new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`)) + 1
}

async function findDefinition($: Engine, name: string, at: Selected, from: Pick, cache = new Map<string, unknown>(), clicked?: number): Promise<Definition | null> {
  const col = columnOf(from, name, clicked)
  const res = await resolveDefinition(defIO($), at.repo, at.file, from.line, from.text, name, Math.max(1, col), cache).catch(() => null)
  const first = res?.found[0]
  if (!res || !first) return null
  // A variable, field or parameter also leads to its type's class, as an IDE's "go to type declaration".
  let typeDef: Definition['typeDef']
  if (res.found.length === 1 && !/^[A-Z]/.test(name)) {
    const declLine = ((await readText($, first.path)) ?? '').split('\n')[first.line - 1] ?? ''
    const typeName = declaredType(langOf(first.path), declLine, name)
    const t = typeName ? await resolveType(defIO($), at.repo, at.file, typeName, cache).catch(() => null) : null
    if (t) typeDef = { ...t, path: toSlash(t.path), typeName }
  }
  return { name, path: toSlash(first.path), line: first.line, via: res.via, choices: res.found.length > 1 ? res.found : [], typeDef }
}

/** Every use of `name`: the language server's references when one is installed, else each line holding it as a word. */
async function showUsages($: Engine, name: string) {
  const [from, at]: [Pick, Selected] = await Promise.all([read($, pick), read($, selected)])
  await update($, looking, () => name)
  const col = columnOf(from, name)
  let items: Place[] = []
  const ts = from.side === 'new' && col > 0 ? await tsPlaces($, at.repo, 'refs', join(at.repo, at.file), from.line, [col]).catch(() => null) : null
  if (ts?.[0]) items = ts[0].filter(p => !p.isDefinition && !p.inLib).map(toPlace)
  let hidden = 0
  // The compiler's answer stands even when it is none; the rules answer only where there is no compiler.
  if (ts?.[0]) {
    const kept = items.filter(i => !/(^|\/)(test|tests|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|Test\.(java|kt)$/.test(i.path))
    hidden = items.length - kept.length
    items = kept
  } else {
    // The definition decides which uses count: the same type's members, the same module's exports.
    // A name declared on the picked line is its own definition.
    const here = from.declared?.includes(name) ? { name, path: join(at.repo, at.file), line: from.line, via: 'here', choices: [] } : null
    const def = here ?? from.found.find(d => d.name === name) ?? (await findDefinition($, name, at, from).catch(() => null))
    const found = await findUsages(defIO($), at.repo, name, def && !def.choices.length ? { path: def.path, line: def.line, text: '' } : undefined).catch(() => ({ items: [], hiddenTests: 0 }))
    items = found.items
    hidden = found.hiddenTests
  }
  await update($, looking, () => '')
  // As IntelliJ does: a declaration with a single usage goes straight to it.
  const only = items.length === 1 ? items[0] : undefined
  if (only) return jumpTo($, name, only.path, only.line, hidden ? `its only usage (${hidden} more in tests)` : 'its only usage')
  const tests = hidden ? ` (${hidden} in tests not shown)` : ''
  await update($, chooser, () => ({ title: items.length ? `${items.length} usage${items.length === 1 ? '' : 's'} of ${name}${tests}` : `No usages of ${name} found${tests}.`, items, side: from.side, line: from.line }))
}

async function goToDefinition($: Engine, name: string) {
  const [from, now]: [Pick, Selected] = await Promise.all([read($, pick), read($, selected)])
  await update($, looking, () => name)
  const found = from.found.find(d => d.name === name) ?? (await findDefinition($, name, now, from).finally(() => update($, looking, () => '')))
  await update($, looking, () => '')
  if (!found) {
    $.ui.toast(`No definition of ${name} found.`)
    return
  }
  if (found.choices.length) {
    await update($, chooser, () => ({ title: `${found.choices.length} places declare ${name}; pick one`, items: found.choices, side: from.side, line: from.line }))
    return
  }
  await jumpTo($, name, found.path, found.line, found.via)
}

/** Opens `path` at `line`, keeping the way back. */
async function jumpTo($: Engine, name: string, path: string, line: number, via: string) {
  const found = { path, line, via }
  await update($, chooser, () => NO_CHOOSER)
  const [at, top, peeked, all, isWhole, picked, landedLine]: [Selected, number, Selected, RepoGroup[], boolean, Pick, number] = await Promise.all([
    read($, selected), read($, diffTop), read($, peek), read($, groups), read($, wholeFile), read($, pick), read($, landed),
  ])
  const from = picked.line ? { side: picked.side, line: picked.line } : { side: 'new' as Side, line: landedLine }
  const inSame = found.path.startsWith(`${at.repo}/`)
  const repo = inSame ? at.repo : (await topLevel($, found.path.slice(0, found.path.lastIndexOf('/')))) || found.path.slice(0, found.path.lastIndexOf('/'))
  const file = found.path.slice(repo.length + 1)
  await update($, trail, list => [...list, { repo: at.repo, file: at.file, top, peek: peeked, whole: isWhole, ...from }])
  const isChanged = all.some(g => g.path === repo && g.files.some(f => f.path === file))
  await update($, peek, () => (isChanged ? NO_FILE : { repo, file }))
  await select($, repo, file)
  const rowOf = async () => {
    const [view, current]: [DiffView, Layout] = await Promise.all([read($, diff), read($, layout)])
    return layoutRows(view, current).findIndex(r => (r.kind === 'line' ? r.side === 'new' && r.cell.no === found.line : r.kind === 'pair' ? r.right?.no === found.line : false))
  }
  let index = await rowOf()
  if (index < 0 && !isWhole) {
    // The definition sits outside the diff's few lines of context: show the whole file to reach it.
    await update($, wholeFile, () => true)
    await loadDiff($, true)
    index = await rowOf()
  }
  if (index >= 0) {
    await scrollToRow($, index, CONTEXT_ABOVE)
    await update($, landed, () => found.line)
    await update($, landedVia, () => found.via)
    void reveal($, found.line)
  } else $.ui.toast(`${name} is at ${file}:${found.line}, which this view cannot show.`)
}

/** Re-lists every repo the pane shows; keeps the open file when it is still changed, else opens the first one. */
async function refresh($: Engine) {
  const ticket = ++listTicket
  const [repos, current, at]: [Repo[], DiffMode, Selected] = await Promise.all([read($, listed), read($, mode), read($, selected)])
  const next = await inBatches(repos, one => listRepo($, one, current))
  if (ticket !== listTicket) return
  await update($, groups, () => next)
  // Java answers need jdtls's index of the checkout: start it now, for the repos this review changes Java in.
  for (const g of next) if (g.files.some(f => f.path.endsWith('.java'))) warmJava($, g.path)
  // First use opens setup, once the repos it ticks stacks from are listed.
  if ((await read($, setupView)).tools === null) void openSetup($, false).catch(() => undefined)
  const peeked = await read($, peek)
  const stillThere = next.some(g => g.path === at.repo && g.files.some(f => f.path === at.file)) || (peeked.file !== '' && peeked.file === at.file && peeked.repo === at.repo)
  if (stillThere) return loadDiff($, true)
  const first = next.find(g => g.files.length)
  await update($, selected, () => (first ? { repo: first.path, file: first.files[0]?.path ?? '' } : NO_FILE))
  await loadDiff($, false)
}

async function show($: Engine, repos: Repo[], text: string) {
  await update($, listed, () => repos)
  await update($, message, () => text)
  await update($, collapsed, () => (repos.length > OPEN_REPOS ? repos.slice(1).map(r => r.path) : []))
  await update($, listTop, () => 0)
  await refresh($)
  const waiting = await read($, pendingFindings)
  if (waiting.length) {
    await update($, pendingFindings, () => [])
    await addFindings($, waiting)
  }
}

/** Loads the saved setup and this machine's tools; on first use (or when asked) opens the card, its boxes ticked from the listed repos. */
async function openSetup($: Engine, isAsked: boolean) {
  const saved = ((await $.store.get('setup').catch(() => undefined)) as SetupState | undefined) ?? NO_SETUP
  const now = await read($, setupView)
  // Asked again (after installing something, say): look again rather than trust the first check.
  const tools = (isAsked ? null : now.tools) ?? (await checkTools($).catch(() => null))
  const isOpen = isAsked || !saved.done
  let picked = saved.stacks
  if (isOpen && !picked.length) {
    const repos = (await read($, groups)).map(g => g.path)
    const lists = await Promise.all(repos.slice(0, 6).map(r => git($, r, ['ls-files']).then(o => o.stdout.split('\n'), () => [] as string[])))
    picked = detectStacks(lists.flat())
  }
  await update($, setupView, () => ({ state: saved, tools, isOpen: isOpen || now.isOpen, picked }))
}

async function saveSetup($: Engine, change: (s: SetupState) => SetupState) {
  const now = await read($, setupView)
  const next = change(now.state)
  await $.store.set('setup', next).catch(() => undefined)
  await update($, setupView, v => ({ ...v, state: next }))
}

async function openDraft($: Engine, side: Side, line: number) {
  const view = await read($, diff)
  if (view.kind !== 'hunks') return
  const row = toRows(view.hunks).find(r => r.kind === 'line' && lineSide(r.cell) === side && r.cell.no === line)
  const code = row?.kind === 'line' ? row.cell.text : ''
  await update($, draft, () => ({ side, line, code }))
}

async function addComment($: Engine, text: string) {
  const [target, at]: [Draft, Selected] = await Promise.all([read($, draft), read($, selected)])
  if (!target.line || !at.file || !text.trim()) return
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  await update($, comments, list => [...list, { id, repo: at.repo, file: at.file, side: target.side, line: target.line, code: target.code, text: text.trim() }])
  await update($, draft, () => NO_DRAFT)
}

async function sendComments($: Engine) {
  const list = await read($, comments)
  if (!list.length) return
  await $.prompt.submit({ text: formatReview(list, baseName) })
  await update($, comments, () => [])
  $.ui.toast(`Sent ${list.length} review comment${list.length === 1 ? '' : 's'} to Claude.`)
}

async function goToLine($: Engine, repo: string, file: string, side: Side, line: number) {
  await select($, repo, file)
  const at = await rowOfLine($, side, line)
  if (at >= 0) {
    await scrollToRow($, at, CONTEXT_ABOVE)
    void reveal($, line, side)
  }
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err))

/** Removes the listed PRs' worktrees, keeping one with unposted comments or changes of its own, and empties the pane. */
async function closePrs($: Engine): Promise<string> {
  const [repos, notes]: [Repo[], ReviewComment[]] = await Promise.all([read($, listed), read($, comments)])
  const prs = repos.flatMap(r => (r.pr ? [r.pr] : []))
  if (!prs.length) return 'No pull request is open in the pane.'
  const kept: string[] = []
  const gone: PrInfo[] = []
  for (const pr of prs) {
    const pending = notes.filter(c => c.repo === pr.worktree).length
    if (pending) {
      kept.push(`${pr.repo}#${pr.number} kept: ${pending} unposted comment${pending === 1 ? '' : 's'}; post or discard them first`)
      continue
    }
    const why = await removeCheckout($, pr).catch(err => `${pr.repo}#${pr.number} kept: ${errText(err)}`)
    if (why) kept.push(why)
    else gone.push(pr)
  }
  const roots = new Set(gone.map(p => p.worktree))
  const under = (path: string) => [...roots].some(r => path === r || path.startsWith(`${r}/`))
  await update($, threads, list => list.filter(t => !roots.has(t.repo)))
  await update($, findings, list => list.filter(f => !roots.has(f.repo)))
  await update($, reviewed, list => list.filter(p => !under(p)))
  const left = repos.filter(r => !r.pr || !roots.has(r.pr.worktree))
  const text = [gone.length ? `Removed the checkout of ${gone.map(p => `${p.repo}#${p.number}`).join(', ')}.` : '', ...kept].filter(Boolean).join(' ')
  if (!left.length) await update($, scope, () => 'session' as const)
  await show($, left, text)
  return text
}

/** Opens the pull requests an argument names, each checked out in a worktree, and loads their GitHub threads and Viewed marks. */
async function openPrs($: Engine, cwd: string, target: string): Promise<string> {
  if (!target) return 'Name a PR: /changes pr <link | owner/repo#N | #N | ticket like PROJ-123>.'
  const sessionRepo = await topLevel($, cwd)
  $.ui.toast(`Finding and checking out the PRs for ${target}…`)
  let found: Omit<PrInfo, 'worktree'>[]
  try {
    found = await resolvePrs($, target, sessionRepo)
  } catch (err) {
    return `Could not look up ${target}: ${errText(err)}`
  }
  if (!found.length) return `No pull request mentions ${target} in its title.`
  const done = await perRepoInTurn(found, p => checkout($, cwd, sessionRepo, p).then(pr => ({ pr, err: '' }), err => ({ pr: null, err: `${p.owner}/${p.repo}#${p.number}: ${errText(err)}` })))
  const repos: Repo[] = done.flatMap(d => (d.pr ? [{ name: `${d.pr.repo} #${d.pr.number}`, path: d.pr.worktree, pr: d.pr }] : []))
  const failed = done.flatMap(d => (d.err ? [d.err] : []))
  await update($, scope, () => 'pr' as const)
  await update($, peek, () => NO_FILE)
  await update($, trail, () => [])
  const names = repos.map(r => `${r.pr?.owner}/${r.pr?.repo}#${r.pr?.number}`).join(', ')
  const text = `${repos.length ? `Reviewing ${names}.` : ''}${failed.length ? ` Failed: ${failed.join('; ')}` : ''}`.trim()
  await show($, repos, text)
  await syncGithub($)
  return text
}

/** Fetches each PR again (a new push moves its worktree to the new head), then relists and reloads GitHub's side. */
async function refreshPrs($: Engine) {
  const cwd = await $.session.cwd()
  const sessionRepo = await topLevel($, cwd)
  const repos = await read($, listed)
  const next = await perRepoInTurn(
    repos,
    async r => {
      if (!r.pr) return r
      const { worktree: _, ...rest } = r.pr
      const fresh = await resolvePrs($, r.pr.url, sessionRepo).then(list => list[0] ?? rest, () => rest)
      const pr = await checkout($, cwd, sessionRepo, fresh).catch(err => {
        $.ui.toast(`${r.name}: ${errText(err)}`)
        return r.pr as PrInfo
      })
      return { ...r, pr }
    },
  )
  await update($, listed, () => next)
  await refresh($)
  await syncGithub($)
}

/** GitHub's line comments and Viewed marks for every listed PR. */
async function syncGithub($: Engine) {
  const prs = (await read($, listed)).flatMap(r => (r.pr ? [r.pr] : []))
  const got = await Promise.all(
    prs.map(async pr => {
      const [ts, vs] = await Promise.all([prThreads($, pr).catch(() => null), prViewed($, pr).catch(() => null)])
      if (!ts || !vs) $.ui.toast(`Could not load GitHub's comments or Viewed marks for #${pr.number}.`)
      return { pr, ts: ts ?? [], vs }
    }),
  )
  const roots = new Set(prs.map(p => p.worktree))
  await update($, threads, list => [...list.filter(t => !roots.has(t.repo)), ...got.flatMap(g => g.ts)])
  for (const g of got) {
    if (!g.vs) continue
    const marks = g.vs.map(path => join(g.pr.worktree, path))
    await update($, reviewed, list => [...list.filter(p => !p.startsWith(`${g.pr.worktree}/`)), ...marks])
  }
}

/** Posts one review per PR: its line comments from the pane, as the chosen event. */
async function submitReviews($: Engine) {
  const [repos, notes, event]: [Repo[], ReviewComment[], ReviewEvent] = await Promise.all([read($, listed), read($, comments), read($, reviewEvent)])
  const posted: string[] = []
  for (const r of repos) {
    if (!r.pr) continue
    // GitHub refuses a whole review if one comment sits outside the PR's diff (Whole file and read-only files allow any line).
    const base = await findBase($, r.path, r.pr)
    const shown = new Map<string, ReturnType<typeof diffLines>>()
    for (const file of new Set(notes.filter(c => c.repo === r.path).map(c => c.file))) {
      const out = base ? (await git($, r.path, ['diff', '--no-color', '--no-ext-diff', '-U3', base.sha, 'HEAD', '--', file])).stdout : ''
      shown.set(file, diffLines(toHunks(out)))
    }
    const isOnDiff = (c: ReviewComment) => !!shown.get(c.file)?.[c.side === 'old' ? 'old' : 'new'].has(c.line)
    const mine = notes.filter(c => c.repo === r.path && isOnDiff(c))
    const outside = notes.filter(c => c.repo === r.path && !isOnDiff(c))
    if (outside.length) $.ui.toast(`#${r.pr.number}: ${outside.length} comment${outside.length === 1 ? ' is' : 's are'} outside the PR's diff, which GitHub refuses; kept here, not posted.`)
    if (!mine.length && event === 'COMMENT') continue
    try {
      const url = await postReview($, r.pr, event, '', mine)
      posted.push(url)
      const ids = new Set(mine.map(c => c.id))
      await update($, comments, list => list.filter(c => !ids.has(c.id)))
    } catch (err) {
      $.ui.toast(`#${r.pr.number} was not posted: ${errText(err)}`)
    }
  }
  if (posted.length) {
    await update($, isPosting, () => false)
    $.ui.toast(`Posted ${posted.length} review${posted.length === 1 ? '' : 's'} on GitHub.`)
    await syncGithub($)
  }
}

// Theme colours, so highlighting follows light and dark mode.
// IDE-like categories on theme colours (they follow light and dark mode): keywords blue-violet, functions yellow,
// types teal, strings orange, numbers green, constants blue, variables and members light blue, comments grey.
const TOKEN_COLOR: Record<Token['kind'], string> = {
  plain: 'text', keyword: 'permission', string: 'claude', comment: 'inactive', number: 'success', type: 'planMode', annotation: 'warning',
  function: 'warning', functionDeclaration: 'warning', constant: 'suggestion', property: 'ide', parameter: 'ide', variable: 'ide',
  tag: 'planMode', attribute: 'ide', typeParameter: 'planMode', docTag: 'permission',
}
const isItalic = (kind: Token['kind']) => kind === 'comment' || kind === 'parameter' || kind === 'typeParameter'
const isBold = (kind: Token['kind']) => kind === 'functionDeclaration' || kind === 'constant'
// shortcut: without the compiler each line is coloured on its own; a line inside a block comment is only known by its leading `*`.
function highlight(line: string, file: string) {
  const kind = infraKind(file)
  return kind ? tokenizeInfra(line, kind) : tokenize(line, /^\s*\*(?!\/)/.test(line)).tokens
}
// Prose has no names to go to: a line of it is drawn as one run, not split into clickable words with code colours.
const PROSE = /\.(md|markdown|mdown|mkd|mdx|txt|text|rst|adoc|asciidoc|org)$|(^|\/)(LICEN[CS]E|COPYING|AUTHORS|NOTICE|CHANGELOG|CHANGES)$/i
export const isProse = (file: string) => PROSE.test(file)
const NOT_NAMES = new Set<Token['kind']>(['keyword', 'string', 'comment', 'number', 'annotation', 'docTag'])
/** Runs split so each name (two letters or more, not a keyword) is its own run with its 1-based column: the clickable words. */
function wordsOf(tokens: Token[], isInfra = false): (Token & { col: number })[] {
  const out: (Token & { col: number })[] = []
  let at = 1
  for (const t of tokens) {
    // Infra names often sit in strings: `variable "region"`, `include "app.labels"`.
    if (NOT_NAMES.has(t.kind) && !(isInfra && t.kind === 'string')) out.push({ ...t, col: 0 })
    else {
      let last = 0
      // In infra files `-` belongs to names (`start-app`, `image-pull-secrets`); in code it is a minus.
      for (const m of t.text.matchAll(isInfra ? /[A-Za-z_$][\w$]*(?:-[\w$]+)*/g : /[A-Za-z_$][\w$]*/g)) {
        if (m[0].length < 2 || KEYWORD_SET.has(m[0])) continue
        if (m.index > last) out.push({ text: t.text.slice(last, m.index), kind: t.kind, col: 0 })
        out.push({ text: m[0], kind: t.kind, col: at + m.index })
        last = m.index + m[0].length
      }
      if (last < t.text.length) out.push({ text: t.text.slice(last), kind: t.kind, col: 0 })
    }
    at += t.text.length
  }
  return out
}
/** A line cut into runs by the compiler's [col, length, kind] classes, gaps left plain. */
function runsOf(line: string, classes: [number, number, string][]): Token[] {
  const out: Token[] = []
  let at = 0
  for (const [col, len, kind] of classes) {
    const start = col - 1
    if (start < at) continue
    if (start > at) out.push({ text: line.slice(at, start), kind: 'plain' })
    out.push({ text: line.slice(start, start + len), kind: (kind in TOKEN_COLOR ? kind : 'plain') as Token['kind'] })
    at = start + len
  }
  if (at < line.length) out.push({ text: line.slice(at), kind: 'plain' })
  return out
}

const SEVERITY_COLOR: Record<string, string> = { important: 'error', pre_existing: 'warning', nit: 'inactive' }

// A review that ran before the pane was asked for, and never sent its findings, is asked for them once.
async function askForFindings($: Engine) {
  if (!(await read($, reviewUnshown))) return
  await update($, reviewUnshown, () => false)
  // From a timer: a prompt sent inside the command.run hook would wait on the turn that hook holds.
  $.clock.after(100, () => $.prompt.submit({ text: FINDINGS_ASK }).catch((err: unknown) => $.ui.toast(`Could not ask Claude for the review findings: ${String(err)}`)))
}

/**
 * Whether a prompt, command or skill name asks for a review: "review" not inside a longer word (review, reviews,
 * code-review, /review), leaving out this mod's own names (`change-review`, `show_review_findings`) and words that
 * only hold the letters, as "preview" does.
 */
export function asksForReview(text: string) {
  return /(?<![a-z])review/i.test(text.replace(/change[-_]review|show_review_findings/gi, ' '))
}

/** The pull request (or ticket) a review prompt or command names, in a form resolvePrs takes; '' when none. A bare number counts only in command args. */
export function prRef(text: string, isArgs = false) {
  const link = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/.exec(text)?.[0]
  if (link) return link
  const short = /(?:^|\s)([\w.-]+\/[\w.-]+#\d+)\b/.exec(text)?.[1]
  if (short) return short
  const n = /(?:\bPR\s*#?|\bpull request\s*#?|(?:^|\s)#)(\d+)\b/i.exec(text)?.[1] ?? (isArgs ? /(?:^|\s)(\d+)(?=\s|$)/.exec(text.replace(/--max-findings[ =]\S+/g, ''))?.[1] : undefined)
  if (n) return `#${n}`
  // shortcut: standards and encodings shaped like ticket keys are skipped by name; add more if one shows up.
  return /\b(?!(?:CVE|CWE|UTF|SHA|ISO|RFC|HTTP|TLS|SSL|AES|RSA|MD|ES|PEP|JSR|JEP|WCAG|UTC|GMT|IEEE|ECMA|X)-)([A-Z][A-Z0-9]+-\d+)\b/.exec(text)?.[1] ?? ''
}

function isPrListed(repos: readonly Repo[], ref: string) {
  if (/^[A-Z][A-Z0-9]+-\d+$/.test(ref)) return repos.some(r => r.pr && new RegExp(`(^|[^A-Za-z0-9])${ref}(?![0-9])`, 'i').test(r.pr.title))
  const m = /([^/\s]+)\/([^/\s#]+)(?:\/pull\/|#)(\d+)$|#(\d+)$/.exec(ref)
  if (!m) return false
  const [, owner, repo, n1, n2] = m
  return repos.some(r => r.pr && r.pr.number === Number(n1 ?? n2) && (!owner || (r.pr.owner.toLowerCase() === owner.toLowerCase() && r.pr.repo.toLowerCase() === repo?.toLowerCase())))
}

/** Places a code review's findings on the listed repos' lines; keeps what has no listed repo yet for the next listing. A reviewed PR opens first. */
async function addFindings($: Engine, raw: readonly Record<string, unknown>[], pr = '', isPrGiven = false) {
  if (raw.length) await update($, reviewUnshown, () => false)
  if (raw.length && pr && !isPrListed(await read($, listed), pr)) {
    const opened = await openPrs($, await $.session.cwd(), pr)
    // A ref only remembered from the prompt may be no PR at all (an issue's #N, a lookalike key): that stays quiet.
    if (opened.includes('Failed:') || (isPrGiven && !opened.startsWith('Reviewing'))) $.ui.toast(`Could not open ${pr} for the review findings: ${opened}`)
  }
  const located = await Promise.all(
    raw.map(async f => {
      const given = toSlash(String(f.file ?? f.path ?? ''))
      const top = isAbsolute(given) && !climbsOut(given) ? await topLevel($, given.slice(0, given.lastIndexOf('/')) || '/') : ''
      return { f, given, root: top && given.startsWith(`${top}/`) ? top : '' }
    }),
  )
  if (!(await read($, listed)).length) {
    const roots = [...new Set(located.map(l => l.root).filter(Boolean))]
    const own = roots.length ? '' : await topLevel($, await $.session.cwd())
    const open = roots.length ? roots : own ? [own] : []
    if (open.length) await show($, open.map(path => ({ name: baseName(path), path })), 'Showing code review findings.')
  }
  const [repos, all]: [Repo[], RepoGroup[]] = await Promise.all([read($, listed), read($, groups)])
  const placed: Finding[] = []
  const kept: Record<string, unknown>[] = []
  const missed: string[] = []
  const rejected: string[] = []
  for (const { f, given, root } of located) {
    const line = Math.max(1, Number(f.line ?? 1) || 1)
    if (climbsOut(given)) {
      rejected.push(`${given}:${line}`)
      continue
    }
    let repo = repos.find(r => isAbsolute(given) && given.startsWith(`${r.path}/`))?.path ?? ''
    // Outside every listed repo, an absolute path still matches by its repo-relative path, e.g. a PR's checkout of the same repo.
    const file = repo ? given.slice(repo.length + 1) : root ? given.slice(root.length + 1) : isAbsolute(given) ? '' : given
    if (!repo && file) repo = all.find(g => g.files.some(c => c.path === file))?.path ?? ''
    if (!repo && file) for (const r of repos) if (!repo && (await $.fs.exists(join(r.path, file)).catch(() => false))) repo = r.path
    if (!repo || !file) {
      missed.push(`${given}:${line}`)
      kept.push({ ...f, file: given })
      continue
    }
    const short = String(f.short_summary ?? f.title ?? '').trim()
    const long = String(f.summary ?? f.detail ?? f.description ?? '').trim()
    const scenario = String(f.failure_scenario ?? '').trim()
    placed.push({
      id: `${Date.now().toString(36)}${placed.length}`,
      repo,
      file,
      line,
      title: short || long || 'Finding',
      detail: [short ? long : '', scenario].filter(Boolean).join('\n\n'),
      severity: String(f.severity ?? f.category ?? ''),
    })
  }
  await update($, findings, list => [...list.filter(o => !placed.some(p => p.repo === o.repo && p.file === o.file && p.line === o.line && p.title === o.title)), ...placed])
  if (kept.length) await update($, pendingFindings, list => [...list, ...kept].slice(-200))
  if (placed.length) {
    await $.ui.open({ id: PANE, title: 'Changes' })
    $.ui.toast(`${placed.length} review finding${placed.length === 1 ? '' : 's'} shown in the Changes pane.`)
  }
  return [
    `Shown ${placed.length} finding${placed.length === 1 ? '' : 's'} in the Changes pane.`,
    missed.length ? `Not in a listed repo yet, kept until /changes lists it: ${missed.join(', ')}.` : '',
    rejected.length ? `Not placed (path climbs out of its repo): ${rejected.join(', ')}.` : '',
  ].filter(Boolean).join(' ')
}

// Keys hold a repo path and a file path; '::' never starts a path git prints.
const fileKey = (repo: string, file: string) => `file:${repo}::${file}`

async function handleSetupPress($: Engine, key: string) {
  const view = await read($, setupView)
  const missingFor = (ids: StackId[]) =>
    [...new Set(ids.flatMap(id => STACKS.find(s => s.id === id)?.tool ?? []))].filter(t => view.tools && !view.tools[t]) as Tool[]
  if (key.startsWith('su:t:')) {
    const id = key.slice(5) as StackId
    await update($, setupView, v => ({ ...v, picked: v.picked.includes(id) ? v.picked.filter((p: StackId) => p !== id) : [...v.picked, id] }))
  } else if (key === 'su:install' || key === 'su:done' || key === 'su:skip') {
    const missing = key === 'su:install' ? missingFor(view.picked) : []
    await saveSetup($, s => ({ ...s, done: true, stacks: key === 'su:skip' ? s.stacks : view.picked }))
    await update($, setupView, v => ({ ...v, isOpen: false }))
    if (missing.length) await $.prompt.submit({ text: installAsk(missing) })
  } else if (key.startsWith('nudge:go:')) await $.prompt.submit({ text: installAsk([key.slice(9) as Tool]) })
  else if (key.startsWith('nudge:x:')) await saveSetup($, s => ({ ...s, dismissed: [...new Set([...s.dismissed, key.slice(8)])] }))
}

async function handlePress($: Engine, key: string) {
  if (key.startsWith('su:') || key.startsWith('nudge:')) return handleSetupPress($, key)
  if (key === 'refresh') await ((await read($, scope)) === 'pr' ? refreshPrs($) : refresh($))
  else if (key === 'post-open') await update($, isPosting, () => true)
  else if (key === 'post-cancel') await update($, isPosting, () => false)
  else if (key === 'post') await submitReviews($)
  else if (key.startsWith('fdis:')) await update($, findings, list => list.filter(f => f.id !== key.slice(5)))
  else if (key === 'fclear') await update($, findings, () => [])
  else if (key.startsWith('fadd:')) {
    const f = (await read($, findings)).find(one => one.id === key.slice(5))
    if (!f) return
    const text = f.detail ? `${f.title}\n\n${f.detail}` : f.title
    await update($, comments, list => [...list, { id: `f${f.id}`, repo: f.repo, file: f.file, side: 'new' as Side, line: f.line, code: '', text }])
    await update($, findings, list => list.filter(one => one.id !== f.id))
  } else if (key.startsWith('fgo:')) {
    const f = (await read($, findings)).find(one => one.id === key.slice(4))
    if (f) await goToLine($, f.repo, f.file, 'new', f.line)
  }
  else if (key === 'tree-up' || key === 'tree-down') {
    const by = (key === 'tree-up' ? -1 : 1) * lastLayout.listPage
    await update($, listTop, n => Math.max(0, Math.min(lastLayout.listMax, n + by)))
  } else if (key === 'up' || key === 'down') {
    const by = (key === 'up' ? -1 : 1) * lastLayout.diffPage
    await update($, diffTop, n => Math.max(0, Math.min(lastLayout.diffMax, n + by)))
  }
  else if (key === 'layout') {
    await update($, layout, now => (now === 'split' ? 'unified' : 'split') as Layout)
    await jumpToChange($)
  } else if (key === 'whole') {
    await update($, wholeFile, now => !now)
    await loadDiff($, false)
  }
  else if (key === 'only') await update($, onlyClaude, now => !now)
  else if (key === 'files') await update($, hideList, now => !now)
  else if (key === 'send') await sendComments($)
  else if (key === 'clear') await update($, comments, () => [])
  else if (key === 'cancel') await update($, draft, () => NO_DRAFT)
  else if (key.startsWith('rev:') || key === 'reviewed') {
    const at = await read($, selected)
    const [repo = '', file = ''] = key === 'reviewed' ? [at.repo, at.file] : key.slice(4).split('::')
    if (!file) return
    const path = join(repo, file)
    await update($, reviewed, list => (list.includes(path) ? list.filter(p => p !== path) : [...list, path]))
    const pr = (await read($, listed)).find(r => r.path === repo)?.pr
    if (pr) {
      const isNow = (await read($, reviewed)).includes(path)
      void setViewed($, pr, file, isNow).catch(async err => {
        await update($, reviewed, list => (isNow ? list.filter(p => p !== path) : [...list, path]))
        $.ui.toast(`Could not change Viewed on GitHub: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    if (at.repo === repo && at.file === file && (await read($, reviewed)).includes(path)) {
      const next = await nextUnreviewed($, repo, file)
      if (next) await select($, next.repo, next.file)
    }
  } else if (key.startsWith('repo:') || key.startsWith('dir:')) {
    const path = key.slice(key.indexOf(':') + 1)
    await update($, collapsed, list => (list.includes(path) ? list.filter(p => p !== path) : [...list, path]))
  } else if (key.startsWith('file:')) {
    const [repo = '', file = ''] = key.slice(5).split('::')
    await update($, peek, () => NO_FILE)
    await update($, trail, () => [])
    await select($, repo, file)
  } else if (key.startsWith('w:')) {
    const [, side = 'new', no = '0', col = '0'] = key.split(':')
    const [view, now]: [DiffView, Pick] = await Promise.all([read($, diff), read($, pick)])
    const row = view.kind === 'hunks' ? toRows(view.hunks).find(r => r.kind === 'line' && r.side === side && r.cell.no === Number(no)) : undefined
    const at = await read($, selected)
    const name = row?.kind === 'line' ? ((infraKind(at.file) ? /^[A-Za-z_$][\w$]*(?:-[\w$]+)*/ : /^[A-Za-z_$][\w$]*/).exec(row.cell.text.slice(Number(col) - 1))?.[0] ?? '') : ''
    if (!name || (now.line === Number(no) && now.side === side && now.word === name)) await update($, pick, () => NO_PICK)
    else await pickLine($, side as Side, Number(no), { name, col: Number(col) })
  } else if (key.startsWith('p:')) {
    const [, side = 'new', no = '0'] = key.split(':')
    const now = await read($, pick)
    if (now.line === Number(no) && now.side === side) await update($, pick, () => NO_PICK)
    else await pickLine($, side as Side, Number(no))
  } else if (key === 'pclose') {
    await update($, pick, () => NO_PICK)
    await update($, chooser, () => NO_CHOOSER)
  } else if (key.startsWith('def:')) await goToDefinition($, key.slice(4))
  else if (key.startsWith('use:')) await showUsages($, key.slice(4))
  else if (key.startsWith('type:')) {
    const t = (await read($, pick)).found.find(d => d.name === key.slice(5))?.typeDef
    if (t) await jumpTo($, t.typeName, t.path, t.line, 'type')
  }
  else if (key === 'chclose') await update($, chooser, () => NO_CHOOSER)
  else if (key.startsWith('ch:')) {
    const list = await read($, chooser)
    const item = list.items[Number(key.slice(3))]
    if (item) await jumpTo($, baseName(item.path), item.path, item.line, list.title.includes('usage') ? 'usages' : 'your choice')
  }
  else if (key === 'back' || key === 'back-here') {
    const stops = await read($, trail)
    const last = stops[stops.length - 1]
    if (!last) return
    await update($, trail, list => list.slice(0, -1))
    await update($, peek, () => last.peek)
    await update($, wholeFile, () => last.whole)
    await select($, last.repo, last.file)
    const index = last.line ? await rowOfLine($, last.side, last.line) : -1
    if (index >= 0) {
      await scrollToRow($, index, CONTEXT_ABOVE)
      void reveal($, last.line, last.side)
    } else await update($, diffTop, () => last.top)
  } else if (key.startsWith('del:') || key.startsWith('rm:')) {
    const id = key.slice(key.indexOf(':') + 1)
    await update($, comments, list => list.filter(one => one.id !== id))
  } else if (key.startsWith('goto:')) {
    const one = (await read($, comments)).find(c => c.id === key.slice(5))
    if (one) await goToLine($, one.repo, one.file, one.side, one.line)
  } else if (key.startsWith('c:')) {
    const [, side, no] = key.split(':')
    await openDraft($, side as Side, Number(no))
  }
}

const lineSide = (cell: Cell): Side => (cell.type === 'del' ? 'old' : 'new')

// --- drawing ---------------------------------------------------------------

const STATUS_COLOR: Record<string, string> = { M: 'warning', A: 'success', '?': 'success', D: 'error', R: 'suggestion' }
const BACKGROUND: Record<Cell['type'], string | undefined> = { add: 'diffAddedDimmed', del: 'diffRemovedDimmed', context: undefined }
const MARK: Record<Cell['type'], string> = { add: '+', del: '-', context: ' ' }
const noop = () => undefined
// How far the last drawing let the code and the tree page, for the arrow buttons.
const lastLayout = { listMax: 0, diffMax: 0, diffPage: 20, listPage: 10 }
// The desktop app freezes on very large drawings, so long diffs and trees are drawn a page at a time.
const CODE_PAGE = 150
const LIST_PAGE = 120
const GUTTER_PAD = 4
// Neutral greys at low opacity read on both light and dark themes.
const HOVER = '#7f7f7f22'
const SELECTED = '#7f7f7f33'
// The line a definition jump landed on: amber, apart from the diff's green and red.
const LANDED = '#d9a40e40'

type ListRow =
  | { kind: 'repo'; group: RepoGroup; count: number; isOpen: boolean; isFirst: boolean }
  | { kind: 'dir'; repo: string; path: string; name: string; depth: number; isCollapsed: boolean }
  | { kind: 'file'; repo: string; change: FileChange; name: string; depth: number }
  | { kind: 'note'; text: string }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: "Review this session's git changes, or a PR or a ticket's PRs, side by side; comment on lines and send them to Claude or GitHub",
      argumentHint: '[all | folder | pr <link | owner/repo#N | #N | TICKET-123> | pr done]',
    })
    // The pane works without the tool where a host refuses plugin tools.
    await $.tool
      .register({
      name: 'show_review_findings',
      description:
        'Shows code review findings as notes on the lines of the Changes pane (the change-review mod), where the person can turn each into a review comment or dismiss it. Call it after reviewing code changes, with each finding on the file and line it is about.',
      inputSchema: {
        type: 'object',
        properties: {
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string', description: 'Path relative to its repo root, or absolute.' },
                line: { type: 'integer', description: '1-based line in the current version of the file.' },
                title: { type: 'string', description: 'The finding in one short line.' },
                detail: { type: 'string', description: 'Why it matters, and what to do.' },
                severity: { type: 'string', enum: ['important', 'pre_existing', 'nit'] },
              },
              required: ['file', 'line', 'title'],
            },
          },
          pr: { type: 'string', description: "The reviewed pull request's link (or owner/repo#N) when the review was of a PR, or the ticket key (e.g. PROJ-123) when it covered a ticket's PRs; the pane then shows those PRs' diffs." },
        },
        required: ['findings'],
      },
    })
      .catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim()
    const cwd = await $.session.cwd()
    const isPrArg = /^pr(\s|$)/i.test(arg)
    if (/^setup$/i.test(arg)) {
      await openSetup($, true)
      await $.ui.open({ id: PANE }).catch(() => undefined)
      return { text: 'Changes: setup is open in the pane.' }
    }
    if (/^pr\s+done$/i.test(arg)) {
      await update($, reviewPr, () => '')
      const done = await closePrs($)
      return { text: `Changes: ${done}` }
    }
    if (isPrArg || /github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|^[\w.-]+\/[\w.-]+#\d+$|atlassian\.net\/browse\/|^[A-Z][A-Z0-9]+-\d+$/.test(arg)) {
      const done = await openPrs($, cwd, isPrArg ? arg.slice(2).trim() : arg)
      await askForFindings($)
      await $.ui.open({ id: PANE, title: 'Changes', focus: true })
      return { text: `Changes: ${done}` }
    }
    // After a review of a PR or ticket, plain /changes stays on those PRs (opening them if needed); `pr done` goes back.
    let lead = ''
    const reviewed = arg ? '' : await read($, reviewPr)
    if (reviewed) {
      const open = await read($, listed)
      const done = isPrListed(open, reviewed)
        ? `Reviewing ${open.flatMap(r => (r.pr ? [`${r.pr.owner}/${r.pr.repo}#${r.pr.number}`] : [])).join(', ')}.`
        : await openPrs($, cwd, reviewed)
      if (done.startsWith('Reviewing')) {
        await askForFindings($)
        await $.ui.open({ id: PANE, title: 'Changes', focus: true })
        return { text: `Changes: ${done} These are the PRs of the last review; /changes pr done goes back to local changes.` }
      }
      lead = `Could not open ${reviewed} from the last review (${done}), so this shows local changes. `
    }
    let text: string
    const scanFolder = async (dir: string) => {
      await update($, scope, () => 'folder' as const)
      const all = await discover($, dir)
      const dirty = await inBatches(all, async one => ((await listRepo($, one, 'head')).files.length ? one : null))
      return { repos: dirty.filter((one): one is Repo => one !== null), total: all.length }
    }
    // Default: the repos Claude changed in this session; with none, the session's own repo; outside a repo, every changed repo in the folder.
    let repos = arg ? [] : (await read($, changedRepos)).map(path => ({ name: baseName(path), path }))
    if (!arg && repos.length) {
      await update($, scope, () => 'session' as const)
      text = sessionNote(repos.length)
    } else {
      const own = arg ? '' : await topLevel($, cwd)
      if (own) {
        await update($, scope, () => 'session' as const)
        repos = [{ name: baseName(own), path: own }]
        text = NOT_EDITED
      } else {
        // `all`, a folder, or a session outside any repo: every repo there with uncommitted changes.
        const dir = toSlash(!arg || arg === 'all' ? cwd : isAbsolute(arg) ? arg : join(cwd, arg))
        const found = await scanFolder(dir)
        repos = found.repos
        const lead = arg ? '' : "Claude hasn't edited a repo in this session yet, so this lists every changed repo here. "
        text = `${lead}${repos.length} of ${found.total} repos in ${dir} have uncommitted changes.`
      }
    }
    await show($, repos, text)
    await askForFindings($)
    await $.ui.open({ id: PANE, title: 'Changes', focus: true })
    return { text: `Changes: ${lead}${text}` }
  })

  // The findings tool is often deferred, so the model never reads its description. On managed machines sec-default
  // passes prompt.compose and skill.prompt on past installed plugins, and the engine drops context a hook adds to a
  // typed /skill, so a review prompt only arms the rule and it rides on the turn's first answered tool call.
  let isReviewTurn = false
  on('command.run', async ($, e, next) => {
    if (asksForReview(e.command)) {
      isReviewTurn = true
      await update($, reviewPr, () => prRef(e.args ?? '', true))
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // A plugin's prompt, such as this plugin's own ask for findings, is not a new review.
    if (!e.isMeta && !e.command && e.origin?.kind !== 'plugin') {
      isReviewTurn = asksForReview(e.text)
      if (isReviewTurn) await update($, reviewPr, () => prRef(e.text))
    }
    return next(e)
  })

  // Mark the files Claude edits, and keep the open view current after anything that can change files.
  on('tool.run', { tool: 'mcp__change-review__show_review_findings' }, async ($, e) => {
    const input = e as unknown as { findings?: Record<string, unknown>[]; pr?: unknown }
    const given = typeof input.pr === 'string' ? input.pr.trim() : ''
    return { result: await addFindings($, Array.isArray(input.findings) ? input.findings : [], given || (await read($, reviewPr)), !!given) }
  })

  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    const tool = String(e.tool)
    if (tool === 'ReportFindings' && result.deny === undefined && result.isError !== true) {
      const list = (e as unknown as { findings?: Record<string, unknown>[] }).findings
      if (Array.isArray(list) && list.length) await addFindings($, list, await read($, reviewPr))
    }
    if (EDIT_TOOLS.has(tool) && result.deny === undefined && result.isError !== true) {
      const input = e as unknown as Record<string, unknown>
      const target = String(input.file_path ?? input.notebook_path ?? '')
      if (target) {
        await update($, touched, list => (list.includes(toSlash(target)) ? list : [...list, toSlash(target)]))
        await update($, reviewed, list => list.filter(p => p !== toSlash(target)))
        await noteRepo($, toSlash(target))
      }
    }
    if ((EDIT_TOOLS.has(tool) || tool === 'Bash') && (await read($, listed)).length) void refresh($).catch(() => undefined)
    const isReviewSkill = tool === 'Skill' && asksForReview(String((e as { skill?: unknown }).skill))
    if (result.deny !== undefined || result.isError === true || !(isReviewTurn || isReviewSkill)) return result
    isReviewTurn = false
    // The review already reported through a findings tool: addFindings has run, nothing to ask for later.
    if (tool === 'ReportFindings' || tool === 'mcp__change-review__show_review_findings') return result
    await update($, reviewUnshown, () => true)
    return { ...result, context: [...(result.context ?? []), FINDINGS_RULE] }
  }).catch(($, e, next) => next(e))


  // The desktop app may not run a Button's own closure, so every control is answered here by its key.
  on('ui.press', { requestId: PANE }, async ($, e) => {
    await handlePress($, e.element)
    return { element: e.element }
  })
  on('ui.select', { requestId: PANE }, async ($, e) => {
    if (e.element === 'event') await update($, reviewEvent, () => e.value as ReviewEvent)
    if (e.element === 'mode') {
      await update($, mode, () => e.value as DiffMode)
      await refresh($)
    }
    return { element: e.element, value: e.value }
  })
  on('ui.input', { requestId: PANE }, async ($, e) => {
    if (e.element === 'draft' && e.kind === 'submit') await addComment($, e.value)
    return { element: e.element, value: e.value }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const table = $.ui.resolve(e)
    const { Box, Text, Button } = table
    const Select = 'Select' in table ? table.Select : null
    const Input = 'Input' in table ? table.Input : null

    const [all, folded, at, currentMode, currentLayout, isOnlyClaude, about, view, topAt, listAt, edited, notes, target, isListHidden, isWhole, done]: [
      RepoGroup[], string[], Selected, DiffMode, Layout, boolean, string, DiffView, number, number, string[], ReviewComment[], Draft, boolean, boolean, string[],
    ] = await Promise.all([
      read($, groups), read($, collapsed), read($, selected), read($, mode), read($, layout), read($, onlyClaude), read($, message),
      read($, diff), read($, diffTop), read($, listTop), read($, touched), read($, comments), read($, draft), read($, hideList), read($, wholeFile),
      read($, reviewed),
    ])
    const [picked, peeked, stops, lookingUp]: [Pick, Selected, Stop[], string] = await Promise.all([read($, pick), read($, peek), read($, trail), read($, looking)])
    const [landedAt, landedHow, choosing, coloured, setup]: [number, string, Chooser, { at: string; lines: Record<string, [number, number, string][]> }, SetupView] = await Promise.all([read($, landed), read($, landedVia), read($, chooser), read($, colors), read($, setupView)])

    // First use: pick your stacks; each shows what it needs on this machine, and one button asks Claude to install the missing ones.
    const needOf = (tool?: Tool) => (!tool ? 'built in' : !setup.tools ? 'checking…' : setup.tools[tool] ? `${tool} ✓ installed` : `needs ${tool}`)
    const missingPicked = [...new Set(setup.picked.flatMap(id => STACKS.find(s => s.id === id)?.tool ?? []))].filter(t => setup.tools && !setup.tools[t])
    const setupCard = setup.isOpen ? (
      <Box flexDirection="column" gap={1} paddingX={1} borderStyle="round" borderColor="claude" overflow="hidden">
        <Text weight="semibold">Set up change-review</Text>
        <Text size="caption" dimColor>
          Tick what you work with. Most support is built in; Java and TypeScript use tools on this machine for exact Go to and usages.
        </Text>
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {STACKS.map(st => (
            <Button key={`su:t:${st.id}`} variant="secondary" onPress={noop}>
              {`${setup.picked.includes(st.id) ? '☑' : '☐'} ${st.label}`}
              <Text dimColor>{`  ${needOf(st.tool)}`}</Text>
            </Button>
          ))}
        </Box>
        <Box flexDirection="row" gap={1} alignItems="center">
          {missingPicked.length ? (
            <Button key="su:install" variant="primary" onPress={noop}>
              {`Install ${missingPicked.join(' and ')}`}
            </Button>
          ) : null}
          <Button key="su:done" variant={missingPicked.length ? 'secondary' : 'primary'} onPress={noop}>
            {missingPicked.length ? 'Not now' : 'Done'}
          </Button>
          <Button key="su:skip" plain dimColor onPress={noop}>
            Skip
          </Button>
          <Text size="caption" dimColor>
            /changes setup opens this again
          </Text>
        </Box>
      </Box>
    ) : null
    // Later, a quiet line when the open file's language misses its tool; dismissed for good with ×.
    const fileTool: Tool | null = at.file.endsWith('.java') ? 'jdtls' : /\.(tsx?|jsx?)$/.test(at.file) ? 'node' : null
    const nudge =
      fileTool && setup.tools && !setup.tools[fileTool] && !setup.isOpen && !setup.state.dismissed.includes(fileTool) ? (
        <Box flexDirection="row" gap={1} alignItems="center" overflow="hidden">
          <Text size="caption" dimColor wrap="truncate-end">
            {fileTool === 'jdtls' ? 'Java: basic lookup. jdtls gives exact Go to and usages, Lombok included.' : 'TypeScript: basic lookup. Node gives exact answers from the repo’s own TypeScript.'}
          </Text>
          <Button key={`nudge:go:${fileTool}`} variant="secondary" onPress={noop}>
            {`Install ${fileTool}`}
          </Button>
          <Button key={`nudge:x:${fileTool}`} plain dimColor onPress={noop}>
            ×
          </Button>
        </Box>
      ) : null
    const [gh, found, isPostOpen, event, currentScope, repos]: [Thread[], Finding[], boolean, ReviewEvent, string, Repo[]] = await Promise.all([
      read($, threads), read($, findings), read($, isPosting), read($, reviewEvent), read($, scope), read($, listed),
    ])
    const prs = repos.flatMap(r => (r.pr ? [r] : []))
    const compiled = coloured.at === colorKey(at, view) && Object.keys(coloured.lines).length ? coloured.lines : null
    const relativeTo = (path: string) => (path.startsWith(`${at.repo}/`) ? path.slice(at.repo.length + 1) : path)
    const ghHere = gh.filter(t => t.repo === at.repo && t.file === at.file)
    const foundHere = found.filter(f => f.repo === at.repo && f.file === at.file)
    const findingCount = (repo: string, file: string) => found.filter(f => f.repo === repo && f.file === file).length
    const isPeek = peeked.file !== '' && peeked.repo === at.repo && peeked.file === at.file

    const cols = e.props.bodyColumns || e.viewport?.columns || 100
    const isWide = cols >= 90
    const showTree = !isListHidden && all.length > 0
    const leftWidth = isWide ? Math.max(26, Math.min(52, Math.floor(cols * 0.3))) : cols
    // The diff panel's border and padding take four columns.
    const diffCols = (showTree && isWide ? cols - leftWidth - 2 : cols) - 4
    const canSplit = diffCols >= 56
    const isTouched = (repo: string, path: string) => edited.includes(join(repo, path))
    const shown = all.map(g => ({ ...g, files: isOnlyClaude ? g.files.filter(f => isTouched(g.path, f.path)) : g.files }))
    const fileCount = shown.reduce((n, g) => n + g.files.length, 0)
    const isReviewed = (repo: string, path: string) => done.includes(join(repo, path))
    const reviewedCount = shown.reduce((n, g) => n + g.files.filter(f => isReviewed(g.path, f.path)).length, 0)
    const here = notes.filter(c => c.repo === at.repo && c.file === at.file)
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
    // A cut text's full form, shown floating under it while the pointer is on its row (the row's Box must be keyed).
    // Drawn as a line of its own inside the row, which the row's clipping cannot hide; the rows below move down while it shows.
    const tip = (full: string, isCut: boolean) =>
      e.surface === 'terminal' || !isCut ? null : (
        <Box display="none" hover={{ display: 'flex' }} paddingTop="xs">
          <Text size="caption" dimColor>{full}</Text>
        </Box>
      )
    const isNarrowSplit = currentLayout === 'split' && !canSplit && at.file !== ''

    // --- toolbar: one row of controls, then the comparison line -------------

    const option = (key: string, isOn: boolean, label: string) =>
      isOn ? (
        <Text weight="semibold" color="claude">
          {label}
        </Text>
      ) : (
        <Button key={key} plain onPress={noop}>
          {label}
        </Button>
      )
    const segment = (key: string, isFirst: boolean, first: string, second: string) => (
      <Box flexDirection="row" gap={1} flexShrink={0}>
        {option(key, isFirst, first)}
        <Text dimColor>/</Text>
        {option(key, !isFirst, second)}
      </Box>
    )
    const toolbar = (
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={2} overflow="hidden">
        <Box flexDirection="row" gap={2} alignItems="center" flexShrink={1} overflow="hidden">
          <Text weight="semibold">Changes</Text>
          {all.length ? (
            <Text size="caption" dimColor tabular wrap="truncate-end">{`${plural(shown.length, 'repo')} · ${plural(fileCount, 'file')}`}</Text>
          ) : null}
        </Box>
        <Box flexDirection="row" gap={3} alignItems="center" flexShrink={0}>
          {segment('whole', !isWhole, 'Changes', 'Whole file')}
          {segment('layout', currentLayout === 'split', 'Side by side', 'Unified')}
          {segment('only', !isOnlyClaude, 'All', "Claude's edits")}
          <Box key="h:refresh" paddingX={1} hover={{ backgroundColor: HOVER }}>
            <Button key="refresh" plain onPress={noop}>
              Refresh
            </Button>
          </Box>
        </Box>
      </Box>
    )
    const Link = 'Link' in table ? table.Link : null
    const compareRow = currentScope === 'pr' ? (
      <Box flexDirection="row" gap={2} alignItems="center" overflow="hidden">
        <Text size="caption" dimColor>Pull request</Text>
        {prs.map(r =>
          Link && r.pr ? (
            <Link key={`pr:${r.path}`} href={r.pr.url} label={`${r.pr.repo}#${r.pr.number}`} />
          ) : (
            <Text size="caption" mono>{`${r.pr?.repo}#${r.pr?.number}`}</Text>
          ),
        )}
        {isNarrowSplit ? (
          <Text size="caption" color="warning" wrap="truncate-end">
            Too narrow for side by side, so this is unified.
          </Text>
        ) : null}
      </Box>
    ) : (
      <Box flexDirection="row" gap={2} alignItems="center" overflow="hidden">
        {Select ? (
          <Box flexShrink={0}>
            <Select
              key="mode"
              label="Compare "
              options={[
                { value: 'head', label: 'Uncommitted vs HEAD' },
                { value: 'base', label: 'Branch vs base (PR)' },
              ]}
              value={currentMode}
              onSelect={noop}
            />
          </Box>
        ) : null}
        {isNarrowSplit ? (
          <Text size="caption" color="warning" wrap="truncate-end">
            {`Too narrow for side by side, so this is unified.${showTree ? ' Hide the files for more room.' : ''}`}
          </Text>
        ) : about && all.length ? (
          <Text size="caption" dimColor wrap="truncate-end">
            {about}
          </Text>
        ) : null}
      </Box>
    )

    // --- review box ----------------------------------------------------------

    const REVIEW_SHOWN = 3
    const isPr = currentScope === 'pr' && prs.length > 0
    const shownFindings = found.filter(f => all.some(g => g.path === f.repo))
    const postCard = isPr && isPostOpen ? (
      <Box flexDirection="column" gap={1} marginTop="xs" paddingX={1} borderStyle="round" borderColor="warning" overflow="hidden">
        <Text weight="semibold">Submit review on GitHub</Text>
        {prs.map(r => {
          const count = notes.filter(c => c.repo === r.path).length
          return (
            <Text size="caption" wrap="truncate-end">
              <Text mono>{`${r.pr?.owner}/${r.pr?.repo}#${r.pr?.number}`}</Text>
              {`  ${count ? plural(count, 'line comment') : 'no line comments'}${!count && event === 'COMMENT' ? ' · skipped' : ''}`}
            </Text>
          )
        })}
        <Box flexDirection="row" gap={2} alignItems="center">
          {Select ? (
            <Select
              key="event"
              label="As "
              options={[
                { value: 'COMMENT', label: 'Comment' },
                { value: 'APPROVE', label: 'Approve' },
                { value: 'REQUEST_CHANGES', label: 'Request changes' },
              ]}
              value={event}
              onSelect={noop}
            />
          ) : null}
          <Button key="post" variant="primary" onPress={noop}>
            Post review
          </Button>
          <Button key="post-cancel" plain dimColor onPress={noop}>
            Cancel
          </Button>
        </Box>
        <Text size="caption" dimColor>Posts publicly on GitHub under your account. Comments on other repos stay here.</Text>
      </Box>
    ) : null
    const findingList = shownFindings.length ? (
      <Box flexDirection="column" marginTop="xs" overflow="hidden">
        <Box flexDirection="row" gap={2} alignItems="center">
          <Text size="caption" weight="semibold" color="warning">{`◆ ${plural(shownFindings.length, 'review finding')}`}</Text>
          <Button key="fclear" plain dimColor onPress={noop}>
            Clear findings
          </Button>
        </Box>
        {shownFindings.slice(0, REVIEW_SHOWN).map(f => (
          <Box key={`h:fgo:${f.id}`} flexDirection="column" hover={{ backgroundColor: HOVER }}>
          <Box flexDirection="row" gap={1} alignItems="center" overflow="hidden">
            <Button key={`fgo:${f.id}`} plain onPress={noop}>
              <Text mono size="caption" color={SEVERITY_COLOR[f.severity] ?? 'warning'}>{`${baseName(f.repo)}/${f.file}:${f.line}`}</Text> <Text size="caption">{clip(f.title, 60)}</Text>
            </Button>
          </Box>
            {tip(`${f.file}:${f.line} — ${f.title}`, f.title.length > 60 || f.file.length + 70 > cols - 8)}
          </Box>
        ))}
        {shownFindings.length > REVIEW_SHOWN ? <Text size="caption" dimColor>{`and ${shownFindings.length - REVIEW_SHOWN} more`}</Text> : null}
      </Box>
    ) : null
    const reviewBar = notes.length || isPr || shownFindings.length ? (
      <Box flexDirection="column" borderStyle="round" borderColor="claude" paddingX={1} overflow="hidden">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Box flexDirection="row" gap={1} alignItems="center">
            <Text weight="semibold">Review</Text>
            <Text size="caption" dimColor>{plural(notes.length, 'comment')}</Text>
          </Box>
          <Box flexDirection="row" gap={2} alignItems="center" flexShrink={0}>
            {notes.length ? (
              <Button key="clear" plain dimColor onPress={noop}>
                Discard all
              </Button>
            ) : null}
            {notes.length ? (
              <Button key="send" variant={isPr ? 'secondary' : 'primary'} onPress={noop}>
                Send to Claude
              </Button>
            ) : null}
            {isPr && !isPostOpen ? (
              <Button key="post-open" variant="primary" onPress={noop}>
                Submit review…
              </Button>
            ) : null}
          </Box>
        </Box>
        {postCard}
        {findingList}
        {notes.slice(0, REVIEW_SHOWN).map(c => (
          <Box key={`h:goto:${c.id}`} flexDirection="column" hover={{ backgroundColor: HOVER }}>
          <Box flexDirection="row" gap={1} alignItems="center" overflow="hidden">
            <Button key={`goto:${c.id}`} plain onPress={noop}>
              <Text mono size="caption" color="claude">{`${baseName(c.repo)}/${c.file}:${c.line}`}</Text> <Text size="caption">{clip(c.text, 60)}</Text>
            </Button>
            <Button key={`del:${c.id}`} plain dimColor onPress={noop}>
              ×
            </Button>
          </Box>
            {tip(`${c.file}:${c.line} — ${c.text}`, c.text.length > 60 || c.file.length + 70 > cols - 8)}
          </Box>
        ))}
        {notes.length > REVIEW_SHOWN ? <Text size="caption" dimColor>{`and ${notes.length - REVIEW_SHOWN} more`}</Text> : null}
      </Box>
    ) : null


    // --- file tree -------------------------------------------------------------

    const listRows: ListRow[] = shown.flatMap((g, i): ListRow[] => {
      const isOpen = !folded.includes(g.path)
      const head: ListRow[] = [{ kind: 'repo', group: g, count: g.files.length, isOpen, isFirst: i === 0 }]
      if (!isOpen) return head
      if (g.error) return [...head, { kind: 'note', text: g.error }]
      if (!g.files.length) return [...head, { kind: 'note', text: isOnlyClaude ? 'No file Claude edited' : 'No changes' }]
      // Folded folders are kept in `collapsed` as `<repo>::<folder>`.
      const shut = new Set(folded.filter(k => k.startsWith(`${g.path}::`)).map(k => k.slice(g.path.length + 2)))
      return [...head, ...toTree(g.files, shut).map(row => ({ ...row, repo: g.path }))]
    })
    // Rows inside a repo get a little air above and below on desktop (none on the terminal), so they count a bit taller.
    const ROW = e.surface === 'terminal' ? 1 : 1.35
    const REPO_GAP = e.surface === 'terminal' ? 0 : 0.5
    const treeHeights = listRows.map(r => ROW + (r.kind === 'repo' && !r.isFirst ? REPO_GAP : 0))
    const treeWindow = fitWindow(treeHeights, listAt, LIST_PAGE)
    const indent = (depth: number) => (depth + 1) * 2
    // A name's proportional letters take about this much of a mono cell each.
    const NAME_CELL = 0.75
    // A desktop Button is only as wide as its text: mono no-break spaces stretch it to just short of the checkbox (a cell each; overflow would draw an ellipsis).
    const rowFill = (used: number) =>
      e.surface === 'terminal' ? null : <Text mono>{'\u00a0'.repeat(Math.max(0, leftWidth - 4 - 4 - used))}</Text>

    // Room in the files panel for a row's text, after its border, padding and the count or checkbox.
    const treeRoom = leftWidth - 8
    // Cut checks count proportional letters generously, so a tip shows when in doubt.
    const CUT_CELL = 0.9

    const treeRow = (row: ListRow) => {
      if (row.kind === 'note') return (
        <Box paddingY="xs" paddingLeft={indent(0)}>
          <Text size="caption" dimColor wrap="truncate-end">{row.text}</Text>
        </Box>
      )
      if (row.kind === 'repo') {
        return (
          <Box key={`h:repo:${row.group.path}`} marginTop={row.isFirst ? 0 : 'sm'} paddingY="xs" flexDirection="column" hover={{ backgroundColor: HOVER }}>
          <Box flexDirection="row" justifyContent="space-between" gap={1} overflow="hidden">
            <Button key={`repo:${row.group.path}`} plain onPress={noop}>
              <Text wrap="truncate-end">
                {`${row.isOpen ? '▾' : '▸'} `}
                <Text weight="semibold">{row.group.name}</Text> <Text size="caption" dimColor>{row.group.label}</Text>
              </Text>
            </Button>
            <Text size="caption" dimColor tabular>
              {String(row.count)}
            </Text>
          </Box>
            {tip(`${row.group.name} · ${row.group.label}`, 2 + row.group.name.length + 1 + row.group.label.length * CUT_CELL > treeRoom)}
          </Box>
        )
      }
      if (row.kind === 'dir') {
        return (
          <Box key={`h:dir:${row.repo}::${row.path}`} paddingY="xs" paddingLeft={indent(row.depth)} flexDirection="column" hover={{ backgroundColor: HOVER }}>
            <Box flexDirection="row" overflow="hidden">
              <Button key={`dir:${row.repo}::${row.path}`} plain onPress={noop}>
                <Text weight="medium" wrap="truncate-end">{`${row.isCollapsed ? '▸' : '▾'} ${row.name}`}</Text>
              </Button>
            </Box>
            {tip(row.path, indent(row.depth) + 2 + row.name.length * CUT_CELL > treeRoom + 2)}
          </Box>
        )
      }
      const isOn = at.repo === row.repo && at.file === row.change.path
      const isDone = isReviewed(row.repo, row.change.path)
      return (
        <Box
          key={`h:${fileKey(row.repo, row.change.path)}`}
          paddingY="xs"
          paddingLeft={indent(row.depth)}
          flexDirection="column"
          backgroundColor={isOn ? SELECTED : undefined}
          hover={{ backgroundColor: isOn ? SELECTED : HOVER }}
        >
          <Box flexDirection="row" gap={1} overflow="hidden">
          <Box flexDirection="column" alignItems="stretch" flexShrink={1} flexGrow={1} overflow="hidden">
            <Button key={fileKey(row.repo, row.change.path)} label={row.change.path} plain onPress={noop}>
              <Text mono size="caption" weight="bold" color={STATUS_COLOR[row.change.status] ?? 'inactive'}>
                {row.change.status}
              </Text>{' '}
              <Text wrap="truncate-middle" weight={isOn ? 'semibold' : 'regular'} color={isOn ? 'claude' : undefined} dimColor={isDone && !isOn}>
                {row.name}
              </Text>
              {isTouched(row.repo, row.change.path) ? <Text size="caption" color="claude">{'  ●'}</Text> : null}
              {findingCount(row.repo, row.change.path) ? <Text size="caption" color="warning">{`  ◆${findingCount(row.repo, row.change.path)}`}</Text> : null}
              {rowFill(
                indent(row.depth) + 2 + Math.ceil(row.name.length * NAME_CELL) + (isTouched(row.repo, row.change.path) ? 2 : 0) + (findingCount(row.repo, row.change.path) ? 4 : 0),
              )}
            </Button>
          </Box>
          <Button key={`rev:${row.repo}::${row.change.path}`} plain dimColor={!isDone} onPress={noop}>
            <Text color={isDone ? 'success' : undefined}>{isDone ? '☑' : '☐'}</Text>
          </Button>
          </Box>
          {tip(row.change.from ? `${row.change.from} → ${row.change.path}` : row.change.path, indent(row.depth) + 2 + row.name.length * CUT_CELL > treeRoom)}
        </Box>
      )
    }

    const fileList = (
      <Box flexDirection="column" width={leftWidth} flexShrink={0} borderStyle="round" borderColor="inactive" paddingX={1} overflow="hidden">
        <Box flexDirection="row" justifyContent="space-between" gap={1} overflow="hidden">
          <Box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
            <Text weight="semibold">Files</Text>
            <Text size="caption" color={fileCount && reviewedCount === fileCount ? 'success' : undefined} dimColor={reviewedCount < fileCount} tabular wrap="truncate-end">
              {`${reviewedCount}/${fileCount} ${currentScope === 'pr' ? 'viewed' : 'reviewed'}`}
            </Text>
          </Box>
          <Box flexDirection="row" gap={2} alignItems="center" flexShrink={1} overflow="hidden">
            {shown.some(g => g.files.some(f => isTouched(g.path, f.path))) ? (
              <Text size="caption" wrap="truncate-end">
                <Text color="claude">●</Text> edited by Claude
              </Text>
            ) : null}
            <Box flexShrink={0}>
              <Button key="files" variant="secondary" onPress={noop}>
                ◂ Hide
              </Button>
            </Box>
          </Box>
        </Box>
        {listRows.slice(treeWindow.start, treeWindow.end).map(treeRow)}
        {treeWindow.maxTop > 0 ? (
          <Box flexDirection="row" gap={2} alignItems="center" marginTop={1}>
            <Box key="h:tree-up" paddingX={1} hover={{ backgroundColor: HOVER }}>
              <Button key="tree-up" plain dimColor={treeWindow.start === 0} onPress={noop}>
                ↑
              </Button>
            </Box>
            <Box key="h:tree-down" paddingX={1} hover={{ backgroundColor: HOVER }}>
              <Button key="tree-down" plain dimColor={treeWindow.start >= treeWindow.maxTop} onPress={noop}>
                ↓
              </Button>
            </Box>
            <Text size="caption" dimColor tabular>{`${treeWindow.start + 1}–${treeWindow.end} of ${listRows.length}`}</Text>
          </Box>
        ) : null}
      </Box>
    )

    // --- code area -------------------------------------------------------------

    const commentsAt = (side: Side, no: number) => here.filter(c => c.side === side && c.line === no)
    const isDraftAt = (side: Side, no: number) => target.line === no && target.side === side
    const isPickAt = (side: Side, no: number) => (picked.line === no && picked.side === side) || isLandedAt(side, no)
    const isLandedAt = (side: Side, no: number) => side === 'new' && no === landedAt && stops.length > 0
    const isChooserAt = (side: Side, no: number) => choosing.line === no && choosing.side === side && choosing.title !== ''
    const threadsAt = (side: Side, no: number) => ghHere.filter(t => t.side === side && t.line === no)
    const findingsAt = (side: Side, no: number) => (side === 'new' ? foundHere.filter(f => f.line === no) : [])
    const commentRows = (side: Side, no: number) => {
      const mine = commentsAt(side, no)
      const isDrafting = isDraftAt(side, no)
      const room = Math.max(20, diffCols - GUTTER_PAD - 14)
      const lines = (text: string) => text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / room)), 0)
      const ts = threadsAt(side, no)
      const fs = findingsAt(side, no)
      return (
        (isPickAt(side, no) ? 4 : 0) +
        (isChooserAt(side, no) ? 3 + Math.min(CHOOSER_MAX, choosing.items.length) : 0) +
        (mine.length || isDrafting ? 4 + mine.reduce((n, c) => n + lines(c.text), 0) + (isDrafting ? 3 : 0) : 0) +
        (ts.length ? 3 + ts.reduce((n, t) => n + 1 + lines(t.body), 0) : 0) +
        fs.reduce((n, f) => n + 5 + lines(f.title) + (f.detail ? lines(f.detail) : 0), 0)
      )
    }

    const cameFrom = stops[stops.length - 1]
    const chips = (side: Side, no: number) => {
      // The landed line keeps its Back row, and a menu opened on it shows below that.
      const back =
        isLandedAt(side, no) && cameFrom ? (
          <Box flexDirection="row" gap={1} alignItems="center" marginLeft={GUTTER_PAD + 2} marginY="xs" overflow="hidden">
            <Button key="back-here" variant="secondary" onPress={noop}>
              ‹ Back
            </Button>
            <Text size="caption" dimColor wrap="truncate-middle">{`to ${baseName(cameFrom.file)}${landedHow ? ` · found by ${landedHow}` : ''}`}</Text>
          </Box>
        ) : null
      if (!(picked.line === no && picked.side === side)) return back
      const names = picked.found
      const declaredNames = picked.declared ?? []
      const isEmpty = !names.length && !declaredNames.length
      const menu = (
        <Box flexDirection="row" flexWrap="wrap" gap={1} alignItems="center" marginLeft={GUTTER_PAD + 2} marginY="xs" overflow="hidden">
          <Text size="caption" dimColor>
            {picked.isResolving
              ? 'Finding definitions…'
              : lookingUp
                ? `Opening ${lookingUp}…`
                : picked.word
                  ? isEmpty ? `Nothing to go to for ${picked.word}` : picked.word
                  : isEmpty ? 'Nothing to go to on this line' : names.length ? 'Go to' : 'Declared here'}
          </Text>
          {names.flatMap(n => [
            <Button key={`def:${n.name}`} variant="secondary" onPress={noop}>
              {picked.word ? `Go to definition${n.choices.length ? ` (${n.choices.length})` : ''}` : n.choices.length ? `${n.name} (${n.choices.length})` : n.name}
            </Button>,
            ...(n.typeDef
              ? [
                  <Button key={`type:${n.name}`} variant="secondary" onPress={noop}>
                    {picked.word ? `Go to type ${n.typeDef.typeName}` : `${n.name}: ${n.typeDef.typeName}`}
                  </Button>,
                ]
              : []),
          ])}
          {declaredNames.map(n => (
            <Button key={`use:${n}`} variant="secondary" onPress={noop}>
              {picked.word ? 'Show usages' : `usages of ${n}`}
            </Button>
          ))}
          <Button key="pclose" plain dimColor onPress={noop}>
            ×
          </Button>
        </Box>
      )
      return back ? <Box flexDirection="column">{back}{menu}</Box> : menu
    }

    const chooserBlock = (side: Side, no: number) => {
      if (!isChooserAt(side, no)) return null
      const shown = choosing.items.slice(0, CHOOSER_MAX)
      return (
        <Box flexDirection="column" marginLeft={GUTTER_PAD + 2} marginY="xs" paddingX={1} borderStyle="round" borderColor="inactive" overflow="hidden">
          <Box flexDirection="row" justifyContent="space-between" gap={2}>
            <Text size="caption" dimColor>
              {choosing.title}
            </Text>
            <Button key="chclose" plain dimColor onPress={noop}>
              ×
            </Button>
          </Box>
          {shown.map((item, i) => (
            <Box key={`h:ch:${i}`} hover={{ backgroundColor: HOVER }}>
              <Button key={`ch:${i}`} plain onPress={noop}>
                {/* The file name leads: the row is cut at its end, and the folder matters least. */}
                {`${baseName(item.path)}:${item.line}${item.text ? `  ${item.text}` : ''}`}
                {relativeTo(item.path).includes('/') ? <Text dimColor>{`  ${relativeTo(item.path).slice(0, relativeTo(item.path).lastIndexOf('/'))}`}</Text> : null}
              </Button>
            </Box>
          ))}
          {choosing.items.length > shown.length ? <Text size="caption" dimColor>{`and ${choosing.items.length - shown.length} more`}</Text> : null}
        </Box>
      )
    }

    const threadBlock = (side: Side, no: number) => {
      const ts = threadsAt(side, no)
      if (!ts.length) return null
      const ordered = ts.filter(t => !t.replyTo || !ts.some(r => r.id === t.replyTo)).flatMap(root => [root, ...ts.filter(t => t.replyTo === root.id)])
      return (
        <Box flexDirection="column" marginLeft={GUTTER_PAD + 2} marginY="xs" paddingX={1} borderStyle="round" borderColor="inactive" overflow="hidden">
          <Text size="caption" dimColor>{`GitHub · ${plural(ts.length, 'comment')}${ts.some(t => t.isOutdated) ? ' · outdated' : ''}`}</Text>
          {ordered.map(t => (
            <Box flexDirection="column" marginLeft={t.replyTo ? 2 : 0} marginTop="xs">
              <Text size="caption" weight="semibold">{`${t.replyTo ? '↳ ' : ''}@${t.author}`}</Text>
              <Text>{t.body}</Text>
            </Box>
          ))}
        </Box>
      )
    }

    const findingBlock = (side: Side, no: number) =>
      findingsAt(side, no).map(f => (
        <Box flexDirection="column" marginLeft={GUTTER_PAD + 2} marginY="xs" paddingX={1} borderStyle="round" borderColor={SEVERITY_COLOR[f.severity] ?? 'warning'} overflow="hidden">
          <Box flexDirection="row" justifyContent="space-between" gap={2}>
            <Box flexShrink={1}>
              <Text>
                <Text size="caption" weight="bold" color={SEVERITY_COLOR[f.severity] ?? 'warning'}>{`◆ ${f.severity ? f.severity.replace('_', ' ') : 'finding'}`}</Text> <Text weight="semibold">{f.title}</Text>
              </Text>
            </Box>
            <Box flexDirection="row" gap={1} flexShrink={0}>
              <Button key={`fadd:${f.id}`} variant="secondary" onPress={noop}>
                Add as comment
              </Button>
              <Button key={`fdis:${f.id}`} plain dimColor onPress={noop}>
                Dismiss
              </Button>
            </Box>
          </Box>
          {f.detail ? <Text dimColor>{f.detail}</Text> : null}
        </Box>
      ))

    // In side by side the line's menu sits under the half that was clicked, not across both.
    const underHalf = (half: 'left' | 'right' | undefined, node: ReturnType<typeof chips>) =>
      !half || !node ? node : (
        <Box flexDirection="row" justifyContent={half === 'left' ? 'flex-start' : 'flex-end'}>
          <Box width="50%" flexShrink={1} overflow="hidden">{node}</Box>
        </Box>
      )
    const commentBlock = (side: Side, no: number, half?: 'left' | 'right') => {
      const mine = commentsAt(side, no)
      const isDrafting = isDraftAt(side, no)
      const extra = [underHalf(half, chips(side, no)), underHalf(half, chooserBlock(side, no)), threadBlock(side, no), ...findingBlock(side, no)]
      if (!mine.length && !isDrafting) return extra
      return [...extra, (
        <Box flexDirection="column" marginLeft={GUTTER_PAD + 2} marginY={1} paddingX={1} borderStyle="round" borderColor="claude" overflow="hidden">
          {mine.map(c => (
            <Box flexDirection="row" justifyContent="space-between" gap={2}>
              <Box flexShrink={1}>
                <Text>{c.text}</Text>
              </Box>
              <Button key={`rm:${c.id}`} plain dimColor onPress={noop}>
                Delete
              </Button>
            </Box>
          ))}
          {isDrafting && Input ? (
            <Box flexDirection="row" gap={1} alignItems="center">
              <Input key="draft" placeholder={`Comment on line ${no}`} submitLabel="Add comment" autoFocus onSubmit={noop} />
              <Button key="cancel" plain dimColor onPress={noop}>
                Cancel
              </Button>
            </Box>
          ) : null}
        </Box>
      )]
    }

    // A context line is always commented on its new number, so both views find the comment.
    // The number gets room beyond its digits: a desktop Button pads its label, which clipped numbers in a tight cell.
    const gutter = (cell: Cell, side: Side, width: number, as = `c:${side}:${cell.no}`) => (
      <Box key={`h:${as}`} width={width + GUTTER_PAD} flexShrink={0} justifyContent="flex-end" paddingRight={1} hover={{ backgroundColor: HOVER }}>
        <Button key={as} plain dimColor onPress={noop}>
          <Text mono size="footnote" tabular>{String(cell.no)}</Text>
        </Button>
      </Box>
    )
    // Clicking the code (not the number) shows the line's names as go-to-definition chips.
    // Code is plain Text, which the surface wraps at the real edge (a Button draws one line and cuts the rest).
    // The chips open from a Go to button shown while the pointer is on the line; the terminal, with no pointer, shows it always.
    const code = (cell: Cell, as = `p:${lineSide(cell)}:${cell.no}`) => (
      <Box key={`h:${as}`} flexDirection="row" flexGrow={1} flexShrink={1} gap={1} overflow="hidden">
        <Box flexGrow={1} flexShrink={1} flexDirection="row" flexWrap="wrap" overflow="hidden">
          <Text mono size="footnote">
            {`${MARK[cell.type]} `}
          </Text>
          {(isProse(at.file)
            ? [{ kind: 'plain' as const, text: cell.text, col: 0 }]
            : wordsOf(compiled && cell.type !== 'del' && compiled[String(cell.no)] ? runsOf(cell.text, compiled[String(cell.no)] ?? []) : highlight(cell.text, at.file), !!infraKind(at.file))
          ).map(t => {
            const text = t.text.replace(/\t/g, '  ')
            const run = <Text mono size="footnote" color={t.kind === 'plain' ? undefined : TOKEN_COLOR[t.kind]} italic={isItalic(t.kind)} bold={isBold(t.kind)}>{text}</Text>
            if (!t.col) return run
            const key = `w:${as.split(':')[1]}:${cell.no}:${t.col}`
            return (
              <Button key={key} plain hover={{ underline: true, scope: key }} onPress={noop}>
                {run}
              </Button>
            )
          })}
        </Box>
        {/* Words are clickable where there is a pointer; the terminal keeps a Go to button for the whole line. */}
        {e.surface === 'terminal' ? (
          <Box flexShrink={0}>
            <Button key={as} plain dimColor onPress={noop}>
              Go to
            </Button>
          </Box>
        ) : null}
      </Box>
    )
    // Rows a line takes, for paging only; the desktop's code font is wider than a cell, so it is counted wide.
    const CODE_CELL = e.surface === 'terminal' ? 1 : 1.5
    const pieces = (cell: Cell | undefined, width: number) => (cell ? Math.max(1, Math.ceil(((cell.text.length + 2) * CODE_CELL) / Math.max(8, width - 8))) : 1)
    const hunkRow = (text: string) => (
      <Box marginTop={1} paddingLeft={1} overflow="hidden">
        <Text mono size="caption" dimColor wrap="truncate-end">{`@@ ${text}`}</Text>
      </Box>
    )


    // One window over the diff's rows, each counted at the height it draws, comments included.
    const windowed = <R,>(rows: R[], heightOf: (r: R) => number, draftIndex: number) => {
      const heights = rows.map(heightOf)
      let w = fitWindow(heights, topAt, CODE_PAGE)
      if (draftIndex >= 0 && (draftIndex < w.start || draftIndex >= w.end)) w = { ...fitWindow(heights, draftIndex - 2, CODE_PAGE), maxTop: w.maxTop }
      lastLayout.diffMax = w.maxTop
      lastLayout.diffPage = Math.max(1, w.end - w.start - 3)
      return w
    }

    const unified = (rows: Row[]) => {
      const width = String(Math.max(1, ...rows.map(r => (r.kind === 'line' ? r.cell.no : 0)))).length
      const room = Math.max(10, diffCols - width - GUTTER_PAD - 2)
      const draftIndex = target.line ? rows.findIndex(r => r.kind === 'line' && r.side === target.side && r.cell.no === target.line) : -1
      const w = windowed(
        rows,
        r => (r.kind === 'hunk' ? (isWhole ? 0 : 2) : pieces(r.cell, room) + commentRows(r.side, r.cell.no)),
        draftIndex,
      )
      const first = rows.slice(w.start, w.end).find(r => r.kind === 'line')
      return {
        w,
        count: rows.length,
        firstKey: first?.kind === 'line' ? `c:${first.side}:${first.cell.no}` : '',
        lines: new Set(rows.slice(w.start, w.end).flatMap(r => (r.kind === 'line' ? [`${r.side}:${r.cell.no}`] : []))),
        numbers: rows.slice(w.start, w.end).flatMap(r => (r.kind === 'line' ? [r.cell.no] : [])),
        tree: rows.slice(w.start, w.end).flatMap(row =>
          row.kind === 'hunk'
            ? isWhole
              ? []
              : [hunkRow(row.text)]
            : [
                <Box flexDirection="row" backgroundColor={row.side === 'new' && row.cell.no === landedAt ? LANDED : BACKGROUND[row.cell.type]}>
                  {gutter(row.cell, row.side, width)}
                  {code(row.cell)}
                </Box>,
                commentBlock(row.side, row.cell.no),
              ],
        ),
      }
    }

    const split = (rows: SplitRow[]) => {
      const width = String(Math.max(1, ...rows.map(r => (r.kind === 'pair' ? Math.max(r.left?.no ?? 0, r.right?.no ?? 0) : 0)))).length
      // Each side shows as many characters as its half of the diff holds, the rest cut with an ellipsis.
      const fits = Math.max(12, Math.floor((diffCols - 1) / 2) - (width + GUTTER_PAD) - 2)
      const half = (cell: Cell | undefined, side: Side, as?: string) => (
        <Box flexDirection="row" width="50%" flexShrink={1} overflow="hidden" backgroundColor={cell ? (side === 'new' && cell.no === landedAt ? LANDED : BACKGROUND[cell.type]) : undefined}>
          {cell ? gutter(cell, side, width, as) : null}
          {cell ? code(cell, as?.replace(/^c:/, 'p:')) : null}
        </Box>
      )
      const draftIndex = target.line
        ? rows.findIndex(r => r.kind === 'pair' && (target.side === 'old' ? r.left?.type === 'del' && r.left.no === target.line : r.right?.no === target.line))
        : -1
      const w = windowed(
        rows,
        r =>
          r.kind === 'hunk'
            ? isWhole
              ? 0
              : 2
            : Math.max(pieces(r.left, fits), pieces(r.right, fits)) + (r.left?.type === 'del' ? commentRows('old', r.left.no) : 0) + (r.right ? commentRows('new', r.right.no) : 0),
        draftIndex,
      )
      const firstPair = rows.slice(w.start, w.end).find(r => r.kind === 'pair')
      return {
        w,
        count: rows.length,
        firstKey: firstPair?.kind === 'pair' ? (firstPair.right ? `c:new:${firstPair.right.no}` : firstPair.left ? `c:old:${firstPair.left.no}` : '') : '',
        // Both sides by number: a removed line on the left has its own old-side number.
        lines: new Set(
          rows.slice(w.start, w.end).flatMap(r =>
            r.kind === 'pair' ? [...(r.left?.type === 'del' ? [`old:${r.left.no}`] : []), ...(r.right ? [`new:${r.right.no}`] : [])] : [],
          ),
        ),
        numbers: rows.slice(w.start, w.end).flatMap(r => (r.kind === 'pair' ? [r.right?.no ?? r.left?.no ?? 0] : [])),
        tree: rows.slice(w.start, w.end).flatMap(row =>
          row.kind === 'hunk'
            ? isWhole
              ? []
              : [hunkRow(row.text)]
            : [
                <Box flexDirection="row" gap={1}>
                  {row.left?.type === 'context' && row.right ? half(row.left, 'new', `c:new:${row.right.no}:l`) : half(row.left, 'old')}
                  {half(row.right, 'new')}
                </Box>,
                row.left?.type === 'del' ? commentBlock('old', row.left.no, 'left') : null,
                row.right ? commentBlock('new', row.right.no, 'right') : null,
              ],
        ),
      }
    }

    lastLayout.diffMax = 0
    let body = <Text dimColor>Select a file to see its changes.</Text>
    if (view.kind === 'text') body = <Text dimColor>{view.text}</Text>
    if (view.kind === 'hunks' && at.file) {
      const rows = toRows(view.hunks)
      const added = rows.filter(r => r.kind === 'line' && r.cell.type === 'add').length
      const removed = rows.filter(r => r.kind === 'line' && r.cell.type === 'del').length
      const drawn = currentLayout === 'split' && canSplit ? split(toSplit(rows)) : unified(rows)
      // This drawing holds the line a Go to or Back waits for: scroll to its first line once it has reached the surface.
      if (wanted && drawn.firstKey && drawn.lines.has(`${wanted.side}:${wanted.no}`)) {
        wanted.key = drawn.firstKey
        void $.clock.sleep(30).then(() => scrollToWanted($), () => undefined)
      }
      const first = drawn.numbers[0]
      const last = drawn.numbers[drawn.numbers.length - 1]
      const isAll = drawn.w.start === 0 && drawn.w.end >= drawn.count
      const repoLabel = repos.find(r => r.path === at.repo)?.pr?.repo ?? baseName(at.repo)
      const dir = at.file.includes('/') ? `${at.file.slice(0, at.file.lastIndexOf('/'))}/` : ''
      body = (
        <Box flexDirection="column" gap={1} overflow="hidden">
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={2} overflow="hidden">
            <Box flexDirection="row" gap={1} alignItems="center" flexShrink={1} overflow="hidden">
              {stops.length ? (
                <Box flexShrink={0}>
                  <Button key="back" variant="secondary" onPress={noop}>
                    ‹ Back
                  </Button>
                </Box>
              ) : null}
              <Box key="h:crumb" flexDirection="column" flexShrink={1} overflow="hidden">
                <Text wrap="truncate-start">
                  <Text size="caption" dimColor>{`${repoLabel}/${dir}`}</Text>
                  <Text weight="semibold">{at.file.slice(at.file.lastIndexOf('/') + 1)}</Text>
                </Text>
                {tip(`${repoLabel}/${at.file}`, (repoLabel.length + at.file.length + 2) * CUT_CELL > diffCols - (diffCols >= 110 ? 62 : 22) - (stops.length ? 10 : 0))}
              </Box>
              {isPeek ? (
                <Text size="caption" dimColor>no changes</Text>
              ) : (
                <Box flexDirection="row" gap={1} flexShrink={0}>
                  <Text size="caption" color="success" tabular>{`+${added}`}</Text>
                  <Text size="caption" color="error" tabular>{`−${removed}`}</Text>
                </Box>
              )}
            </Box>
            <Box flexDirection="row" gap={2} alignItems="center" flexShrink={0}>
              {diffCols >= 110 ? <Text size="caption" dimColor>Number: comment · Go to: definitions</Text> : null}
              {isPeek ? null : (
                <Button key="reviewed" variant={isReviewed(at.repo, at.file) ? undefined : 'secondary'} onPress={noop}>
                  {currentScope === 'pr'
                    ? isReviewed(at.repo, at.file) ? '☑ Viewed' : '☐ Viewed'
                    : isReviewed(at.repo, at.file) ? '☑ Reviewed' : '☐ Mark as reviewed'}
                </Button>
              )}
            </Box>
          </Box>
          <Box flexDirection="column" overflow="hidden">
            {drawn.tree}
          </Box>
          {isAll || first === undefined ? (
            <Text> </Text>
          ) : (
            <Box flexDirection="row" gap={2} alignItems="center" overflow="hidden">
              <Box key="h:up" paddingX={1} hover={{ backgroundColor: HOVER }}>
                <Button key="up" plain dimColor={drawn.w.start === 0} onPress={noop}>
                  ‹ Previous
                </Button>
              </Box>
              <Box key="h:down" paddingX={1} hover={{ backgroundColor: HOVER }}>
                <Button key="down" plain dimColor={drawn.w.end >= drawn.count} onPress={noop}>
                  Next ›
                </Button>
              </Box>
              <Text size="caption" dimColor tabular wrap="truncate-end">{`Lines ${first}–${last ?? first}`}</Text>
            </Box>
          )}
        </Box>
      )
    }

    lastLayout.listMax = treeWindow.maxTop
    lastLayout.listPage = Math.max(1, treeWindow.end - treeWindow.start - 5)

    return (
      <Box flexDirection="column" gap={1}>
        {toolbar}
        {setupCard}
        {compareRow}
        {reviewBar}
        {all.length === 0 ? <Text dimColor>{about || 'Run /changes to list this session’s changes.'}</Text> : null}
        {all.length > 0 ? (
          <Box flexDirection={isWide ? 'row' : 'column'} gap={isWide ? 2 : 1} overflow="hidden">
            {showTree ? fileList : null}
            <Box
              flexDirection="column"
              flexGrow={1}
              flexShrink={1}
              borderStyle="round"
              borderColor="inactive"
              paddingX={1}
              overflow="hidden"
            >
              {showTree ? null : (
                <Box alignSelf="flex-start" marginBottom={1}>
                  <Button key="files" variant="secondary" onPress={noop}>
                    ▸ Show files
                  </Button>
                </Box>
              )}
              {fileCount ? nudge : null}
              {fileCount ? body : <Text dimColor>{isOnlyClaude ? 'Claude has not edited any of these files yet.' : 'No changes to show.'}</Text>}
            </Box>
          </Box>
        ) : null}
      </Box>
    )
  })
}
