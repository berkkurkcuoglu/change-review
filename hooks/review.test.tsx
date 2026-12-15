import { expect, mock, test } from 'claude-code/testing'
import type { CommandRunInput } from 'claude-code'

import { asksForReview, isProse, prRef, sessionNote, viewSig } from './register'
import { lf, looksWindows, socketPath, toSlash } from './host'
import { readyEndpoint } from './tsclient'
import { argCount, declKind, enclosingType, findUsages, receiverOf, resolveDefinition, tokenize } from './definition'
import type { DefIO } from './definition'
import { infraDeclaredSpan, infraUsages, resolveInfra, tokenizeInfra, yamlFind, yamlPath } from './infra'
import { climbsOut, clip, definitionPatterns, diffLines, perRepoInTurn, firstChangeIndex, localDeclaration, parseLocation, symbolsIn, fitWindow, formatReview, parseNameStatus, parseStatus, toHunks, toRows, toSplit, toTree } from './diff'

const ROOT = '/r/app'
/** The token a mocked helper prints in its READY line. */
const TOKEN = '0123456789abcdef0123456789abcdef'
/**
 * An fs event as the mocks match it, on any OS: on Windows the engine hands a hook `C:\r\app\x` for `/r/app/x`,
 * so backslashes read as `/` and a leading drive letter is dropped.
 */
const seen = (e: unknown) => JSON.stringify(e).replace(/\\\\/g, '/').replace(/"[A-Za-z]:\//g, '"/')
const A_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,3 @@',
  ' line1',
  '-old2',
  '+new2',
  ' line3',
  '',
].join('\n')

const PANE = {
  plugin: 'change-review',
  component: 'Pane',
  requestId: 'change-review',
  props: {
    title: 'Changes',
    isFocused: true,
    bodyColumns: 160,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

function fakeGit(argv: readonly string[]) {
  const args = argv.slice(2).join(' ')
  const ok = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
  if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
  if (args.startsWith('status')) return ok(' M src/a.ts\0?? new.txt\0')
  if (args === 'branch --show-current') return ok('main\n')
  if (args.includes('-- src/a.ts')) return ok(A_DIFF)
  if (args.includes('--no-index')) return ok('@@ -0,0 +1 @@\n+hello\n', 1)
  return ok('', 1)
}

test('diff helpers: status, rows, side-by-side pairs, review prompt', () => {
  expect(parseStatus(' M src/a.ts\0?? new.txt\0R  b.ts\0old-b.ts\0 D gone.ts\0')).toEqual([
    { path: 'src/a.ts', status: 'M' },
    { path: 'new.txt', status: '?' },
    { path: 'b.ts', from: 'old-b.ts', status: 'R' },
    { path: 'gone.ts', status: 'D' },
  ])
  expect(parseNameStatus('M\0x.ts\0R100\0old.ts\0new.ts\0')).toEqual([
    { path: 'x.ts', status: 'M' },
    { from: 'old.ts', path: 'new.ts', status: 'R' },
  ])

  const hunks = toHunks(A_DIFF)
  expect(hunks).toHaveLength(1)
  const rows = toRows(hunks)
  const lines = rows.flatMap(r => (r.kind === 'line' ? [`${r.side}:${r.cell.type}:${r.cell.no}`] : []))
  expect(lines).toEqual(['new:context:1', 'old:del:2', 'new:add:2', 'new:context:3'])

  const split = toSplit(rows).flatMap(r => (r.kind === 'pair' ? [`${r.left?.no ?? '-'}|${r.right?.no ?? '-'}`] : []))
  expect(split).toEqual(['1|1', '2|2', '3|3'])

  // A context line after an added line: its old number lags the new one.
  const shifted = toSplit(toRows(['@@ -5,2 +5,3 @@\n a\n+b\n c']))
  expect(shifted.flatMap(r => (r.kind === 'pair' ? [`${r.left?.no ?? '-'}|${r.right?.no ?? '-'}`] : []))).toEqual(['5|5', '-|6', '6|7'])

  const name = (p: string) => p.split('/').pop() ?? p
  const one = formatReview([{ id: '1', repo: '/r/app', file: 'a.ts', side: 'new', line: 2, code: 'new2', text: 'rename' }], name)
  expect(one).toContain('changes in app')
  expect(one).toContain('1. a.ts:2')
  expect(one).toContain('`new2`')
  const two = formatReview(
    [
      { id: '1', repo: '/r/app', file: 'a.ts', side: 'old', line: 4, code: '', text: 'why removed?' },
      { id: '2', repo: '/r/lib', file: 'b.ts', side: 'new', line: 1, code: '', text: 'ok' },
    ],
    name,
  )
  expect(two).toContain('app/a.ts:4 (removed line)')
  expect(two).toContain('lib/b.ts:1')
})

test('the file list is a folder tree: folders first, single-child chains merged, folded folders hidden', () => {
  const files = [
    { path: 'README.md', status: 'M' },
    { path: 'src/main/java/com/mi/App.java', status: 'M' },
    { path: 'src/main/java/com/mi/util/Strings.java', status: 'A' },
    { path: 'src/test/AppTest.java', status: '?' },
    { path: 'docs/a.md', status: 'M' },
  ]
  const draw = (shut: string[]) =>
    toTree(files, new Set(shut)).map(r => `${'  '.repeat(r.depth)}${r.kind === 'dir' ? `${r.isCollapsed ? '+' : '-'}${r.name}/` : r.name}`)
  expect(draw([])).toEqual([
    '-docs/',
    '  a.md',
    '-src/',
    '  -main/java/com/mi/',
    '    -util/',
    '      Strings.java',
    '    App.java',
    '  -test/',
    '    AppTest.java',
    'README.md',
  ])
  expect(draw(['src/main/java/com/mi'])).toEqual(['-docs/', '  a.md', '-src/', '  +main/java/com/mi/', '  -test/', '    AppTest.java', 'README.md'])
})

test('comment on a line, send it to Claude, mark and filter Claude-edited files', async ($, on) => {
  const submitted: string[] = []
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => ({ value: fakeGit(e.argv) }))
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('tool.call', () => ({ result: {} }))

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: `file:${ROOT}::src/a.ts` })).toBeDefined()
    expect(await ui.find({ key: `file:${ROOT}::new.txt` })).toBeDefined()
    // The first file's diff is open: its code is drawn, not an empty pane.
    expect(await ui.find({ type: 'Box', text: /^[ +-] new2$/ })).toBeDefined()
    expect(await ui.find({ type: 'Box', text: /^[ +-] old2$/ })).toBeDefined()
    // Side by side by default: both sides of the edited line take comments.
    expect(await ui.find({ key: 'c:old:2' })).toBeDefined()
    expect(await ui.find({ key: 'c:new:2' })).toBeDefined()
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'c:new:2' })
  expect(await ui.find({ key: 'draft' })).toBeDefined()
  await ui.input({ key: 'draft', text: 'call it renamed2' })
  expect(await ui.find({ key: 'draft' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /call it renamed2/ })).toBeDefined()

  // An empty comment adds nothing.
  await ui.press({ key: 'c:old:2' })
  await ui.input({ key: 'draft', text: '   ' })
  await ui.press({ key: 'cancel' })
  expect(await ui.find({ key: 'draft' })).toBeUndefined()

  // Unified view keeps the comment on the same line.
  await ui.press({ key: 'layout' })
  expect(await ui.find({ key: 'c:new:2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /call it renamed2/ })).toBeDefined()

  await ui.press({ key: 'send' })
  expect(submitted).toHaveLength(1)
  expect(submitted[0]).toContain('src/a.ts:2')
  expect(submitted[0]).toContain('changes in app')
  expect(submitted[0]).toContain('call it renamed2')
  expect(submitted[0]).toContain('`new2`')
  expect(await ui.find({ key: 'send' })).toBeUndefined()

  // The open file's row is highlighted.
  expect((await ui.find({ key: `h:file:${ROOT}::src/a.ts` }))?.props.backgroundColor).toBeDefined()
  expect((await ui.find({ key: `h:file:${ROOT}::new.txt` }))?.props.backgroundColor).toBeUndefined()
  // No legend until Claude has edited something, and the note says so.
  expect(await ui.find({ type: 'Text', text: /edited by Claude/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /hasn't edited a repo in this session yet/ })).toBeDefined()

  // Claude edits a.ts: it is marked, the legend explains the mark, and the filter hides the untouched file.
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'old2', new_string: 'new2' })
  expect(await ui.find({ type: 'Text', text: /edited by Claude/ })).toBeDefined()
  // The note follows: this session's repo is now one Claude changed.
  expect(await ui.find({ type: 'Text', text: /hasn't edited a repo/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^1 repo changed in this session\.$/ })).toBeDefined()
  await ui.press({ key: 'only' })
  expect(await ui.find({ key: `file:${ROOT}::src/a.ts` })).toBeDefined()
  expect(await ui.find({ key: `file:${ROOT}::new.txt` })).toBeUndefined()

  // Folding the src folder hides a.ts, and unfolding shows it again.
  await ui.press({ key: `dir:${ROOT}::src` })
  expect(await ui.find({ key: `file:${ROOT}::src/a.ts` })).toBeUndefined()
  await ui.press({ key: `dir:${ROOT}::src` })
  expect(await ui.find({ key: `file:${ROOT}::src/a.ts` })).toBeDefined()

  // Picking the other file shows its diff.
  await ui.press({ key: 'only' })
  await ui.press({ key: `file:${ROOT}::new.txt` })
  expect(await ui.find({ type: 'Box', text: /^[ +-] hello$/ })).toBeDefined()
  await ui.unmount()
})

test('tick files as reviewed from the tree or the code header; a file Claude edits again is unticked', async ($, on) => {
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => ({ value: fakeGit(e.argv) }))
  on('tool.call', (_, e) => (JSON.stringify(e).includes('fail') ? { result: {}, isError: true } : { result: {} }))
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const tick = (path: string) => ui.find({ key: `rev:${ROOT}::${path}` })
  const count = async () => (await ui.find({ type: 'Text', text: /\d+\/\d+ reviewed/ }))?.text

  expect(await count()).toBe('0/2 reviewed')
  expect((await tick('src/a.ts'))?.text).toBe('☐')
  const isOpen = async (path: string) => (await ui.find({ key: `h:file:${ROOT}::${path}` }))?.props.backgroundColor !== undefined
  // The open file's header button ticks it, the tree shows the tick, and the next unticked file opens.
  expect((await ui.find({ key: 'reviewed' }))?.text).toBe('☐ Mark as reviewed')
  await ui.press({ key: 'reviewed' })
  expect(await count()).toBe('1/2 reviewed')
  expect((await tick('src/a.ts'))?.text).toBe('☑')
  expect(await isOpen('new.txt')).toBe(true)
  expect(await ui.find({ type: 'Box', text: /^[ +-] hello$/ })).toBeDefined()
  // Ticking the last open file stays put: nothing is left to jump to.
  await ui.press({ key: 'reviewed' })
  expect(await count()).toBe('2/2 reviewed')
  expect((await ui.find({ key: 'reviewed' }))?.text).toBe('☑ Reviewed')
  expect(await isOpen('new.txt')).toBe(true)
  // Pressing again unticks, and ticking a file that is not open does not move away.
  await ui.press({ key: `rev:${ROOT}::new.txt` })
  expect(await count()).toBe('1/2 reviewed')
  await ui.press({ key: `rev:${ROOT}::src/a.ts` })
  await ui.press({ key: `rev:${ROOT}::src/a.ts` })
  expect(await isOpen('new.txt')).toBe(true)
  // The whole row opens the file: its label names the path, its text holds the status and name.
  expect((await ui.find({ key: `file:${ROOT}::src/a.ts` }))?.text).toMatch(/M\s+a\.ts/)

  // A failed edit keeps the tick; a real edit by Claude drops it, as the file needs another look.
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'fail', new_string: 'x' })
  expect(await count()).toBe('1/2 reviewed')
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'old2', new_string: 'new2' })
  expect(await count()).toBe('0/2 reviewed')
  expect((await tick('src/a.ts'))?.text).toBe('☐')
  await ui.unmount()
})

test('diff lines, path climbing and per-repo turns', async () => {
  const lines = diffLines(['@@ -1,3 +1,3 @@\n keep1\n-old2\n+new2\n keep3'])
  expect([...lines.new].sort()).toEqual([1, 2, 3])
  expect([...lines.old].sort()).toEqual([1, 2, 3])
  expect(diffLines([]).new.size).toBe(0)
  expect(climbsOut('../x')).toBe(true)
  expect(climbsOut('a/../../x')).toBe(true)
  expect(climbsOut('a/..b/x')).toBe(false)
  expect(climbsOut('src/a.ts')).toBe(false)

  // Two PRs of one repo run one after the other; another repo's runs alongside.
  const log: string[] = []
  const running = new Set<string>()
  let overlapSameRepo = false
  const items = [{ owner: 'o', repo: 'a', n: 1 }, { owner: 'o', repo: 'b', n: 2 }, { owner: 'o', repo: 'a', n: 3 }]
  const out = await perRepoInTurn(items, async it => {
    if (running.has(it.repo)) overlapSameRepo = true
    running.add(it.repo)
    log.push(`start ${it.n}`)
    await Promise.resolve()
    await Promise.resolve()
    log.push(`end ${it.n}`)
    running.delete(it.repo)
    return it.n * 10
  })
  expect(out).toEqual([10, 20, 30])
  expect(overlapSameRepo).toBe(false)
  expect(log.indexOf('start 2')).toBeLessThan(log.indexOf('end 1'))
})

test('symbols, definition patterns and tool locations', () => {
  expect(symbolsIn('  const user = await loadUser(id, Options.DEFAULT) // see Helper').map(s => s.name)).toEqual(['loadUser', 'Options', 'DEFAULT', 'user', 'id'])
  expect(symbolsIn('  return "Call(me)" + format(x)').map(s => s.name)).toEqual(['format'])
  // Variables: nearest declaration above, then a field below; comments and comparisons are not declarations.
  const src = ['class A {', '  run(id: string) {', '    // let total = 0', '    let total = 1', '    if (total == 2) total = 3', '    return total + this.size', '  }', '  private size = 4', '}'].join('\n')
  expect(localDeclaration(src, 'total', 6)).toBe(4)
  expect(localDeclaration(src, 'id', 6)).toBe(2)
  expect(localDeclaration(src, 'size', 6)).toBe(8)
  expect(localDeclaration(src, 'nothing', 6)).toBe(0)
  expect(localDeclaration('String name = "x";\nfor (String item : items) {}\nreturn name;', 'item', 3)).toBe(2)
  expect(localDeclaration('x = 1\nreturn x', 'x', 2)).toBe(1)
  // A call's argument is not a parameter; a function's untyped one is.
  expect(localDeclaration('run(id)\nconst id = 1', 'id', 1)).toBe(2)
  expect(localDeclaration('def go(a, id):\n  return id', 'id', 2)).toBe(1)
  expect(localDeclaration('const f = (id) => id', 'id', 1)).toBe(1)
  expect(symbolsIn('if (x) {}')).toEqual([])
  expect(symbolsIn('a = foo(1)')[0]).toEqual({ name: 'foo', col: 5 })
  expect(parseLocation('Found 1 definition:\n  src/user.ts:3:17')).toEqual({ path: 'src/user.ts', line: 3 })
  expect(parseLocation('/abs/x/Main.java:42')).toEqual({ path: '/abs/x/Main.java', line: 42 })
  expect(parseLocation('No definition found')).toBeNull()
  expect(definitionPatterns('$x')[0]).toContain('\\$x')
})

const DEF_DIFF = 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n import { loadUser } from "./user"\n-const u = 1\n+const u = loadUser(id)\n'
const A_TS = 'import { loadUser } from "./user"\nconst u = loadUser(id)\nconst id = "7"\n'
const DEF_WHOLE = 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,3 +1,3 @@\n import { loadUser } from "./user"\n-const u = 1\n+const u = loadUser(id)\n const id = "7"\n'
const USER_TS = 'import x from "y"\n\nexport function loadUser(id: string) {\n  return fetchUser(id)\n}\n'

test('click a line, pick a name, follow it to its definition and come back', async ($, on) => {
  const toasts: string[] = []
  let lsp: 'answer' | 'error' = 'answer'
  let grepOut = ''
  let hasUserFile = true
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    toasts.push(String((e as { text?: unknown }).text ?? JSON.stringify(e)))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: hasUserFile && seen(e).includes(`${ROOT}/src/user.ts`) }))
  on('fs.read', (_, e) => ({ value: seen(e).includes('user.ts') ? (hasUserFile ? USER_TS : '') : A_TS }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
    if (args.startsWith('status')) return ok(' M src/a.ts\0')
    if (args.includes('-- src/a.ts')) return ok(args.includes('-U1000000') ? DEF_WHOLE : DEF_DIFF)
    if (args.startsWith('grep')) return grepOut && args.includes('loadUser') ? ok(grepOut) : ok('', 1)
    return ok('', 1)
  })
  // Claude Code's LSP tool is never asked: it roots its server at the session's folder, which can hold every repo.
  const lspCalls: string[] = []
  on('tool.call', (_, e) => {
    if (e.tool === 'LSP') lspCalls.push(lsp)
    return { result: {} }
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  // The terminal keeps the whole-line Go to; word clicks are covered on the desktop below.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // Clicking the code of line 2 shows its names; clicking again hides them.
  expect(await ui.find({ key: 'def:loadUser' })).toBeUndefined()
  await ui.press({ key: 'p:new:2' })
  expect(await ui.find({ key: 'def:loadUser' })).toBeDefined()
  await ui.press({ key: 'p:new:2' })
  expect(await ui.find({ key: 'def:loadUser' })).toBeUndefined()

  // The import is followed: the unchanged file opens, read-only, at the definition, with its names ready.
  await ui.press({ key: 'p:new:2' })
  await ui.press({ key: 'def:loadUser' })
  expect(await ui.find({ type: 'Text', text: 'no changes' })).toBeDefined()
  expect(await ui.find({ type: 'Box', text: /export function/ })).toBeDefined()
  expect(await ui.find({ key: 'reviewed' })).toBeUndefined()
  // The jump highlights the line it landed on, and does not reopen chips there.
  expect(await ui.find({ key: 'def:loadUser' })).toBeUndefined()
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props.backgroundColor === '#d9a40e40')).toBe(true)
  // A Back button sits under the landed line, naming where it returns to.
  expect(await ui.find({ key: 'back-here' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^to a\.ts · found by / })).toBeDefined()
  expect(lspCalls).toEqual([])
  // A refresh keeps the read-only file open.
  await ui.press({ key: 'refresh' })
  expect(await ui.find({ type: 'Text', text: 'no changes' })).toBeDefined()

  // Back returns to the diff, and the trail is then empty.
  await ui.press({ key: 'back-here' })
  expect(await ui.find({ type: 'Box', text: /^[ +-] const u = / })).toBeDefined()
  expect(await ui.find({ key: 'back' })).toBeUndefined()
  expect(await ui.find({ key: 'back-here' })).toBeUndefined()

  // Without a language server, the import is followed to the declaration.
  lsp = 'error'
  await ui.press({ key: 'p:new:2' })
  await ui.press({ key: 'def:loadUser' })
  expect(await ui.find({ type: 'Text', text: 'no changes' })).toBeDefined()
  await ui.press({ key: 'back' })

  // A variable declared below the diff's lines: the view switches to the whole file to show it, and Back switches it back.
  await ui.press({ key: 'p:new:2' })
  await ui.press({ key: 'def:id' })
  expect(await ui.find({ type: 'Box', text: /^[ +-] const id = "7"$/ })).toBeDefined()
  expect(await ui.find({ key: 'def:id' })).toBeUndefined()
  await ui.press({ key: 'back' })
  expect((await ui.findAll({ type: 'Box' })).some(b => b.props.backgroundColor === '#d9a40e40')).toBe(false)
  expect(await ui.find({ type: 'Box', text: /^[ +-] const id = "7"$/ })).toBeUndefined()

  // A name with no definition gets no chip; with none for any name, the row says so.
  hasUserFile = false
  await ui.press({ key: 'p:new:2' })
  expect(await ui.find({ key: 'def:loadUser' })).toBeUndefined()
  expect(await ui.find({ key: 'def:id' })).toBeDefined()
  // `u` is declared on this very line, so it gets no chip either.
  expect(await ui.find({ key: 'def:u' })).toBeUndefined()
  await ui.press({ key: 'p:new:1' })
  expect(await ui.find({ type: 'Text', text: 'Nothing to go to on this line' })).toBeDefined()
  expect(await ui.find({ key: 'back' })).toBeUndefined()
  await ui.unmount()
})

const PR_META = { id: 'PR_node5', number: 5, url: 'https://github.com/o/app/pull/5', title: 'PROJ-1 | Fix the thing', headRefOid: 'head5', headRefName: 'bugfix/PROJ-1', baseRefName: 'main', baseRefOid: 'base5' }
const PR_DIFF = 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,3 +1,3 @@\n keep1\n-old2\n+new2\n keep3\n'
const WT = '/w/.change-review/app-pr-5'
const PR_WHOLE = 'diff --git a/src/a.ts b/src/a.ts\n@@ -1,6 +1,6 @@\n keep1\n-old2\n+new2\n keep3\n keep4\n keep5\n keep6\n'

test('/changes pr TICKET: checks the PR out, shows GitHub threads and Viewed, posts a review, takes findings', async ($, on) => {
  const calls: string[] = []
  const posted: string[] = []
  const viewedCalls: string[] = []
  const toasts: string[] = []
  let worktreeMade = false
  let removeFails = true
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__change-review__${(e as { name: string }).name}` } }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: seen(e).includes(`${WT}/src/a.ts`) }))
  on('process.run', (_, e) => {
    const [cmd = '', ...rest] = e.argv
    const args = rest.filter(a => a !== '--no-pager').join(' ')
    const cwd = e.init?.cwd ?? ''
    calls.push(`${cwd}$ ${cmd} ${args}`)
    const ok = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (cmd === 'gh') {
      if (args === 'api user --jq .login') return ok('me\n')
      if (args === 'api --paginate user/orgs --jq .[].login') return ok('o\n')
      if (args.startsWith('search prs PROJ-1')) return ok(JSON.stringify(args.includes('--state open') ? [{ number: 5, title: 'PROJ-1 | Fix the thing', state: 'OPEN', repository: { nameWithOwner: 'o/app' } }, { number: 9, title: 'PROJ-12 | other', state: 'OPEN', repository: { nameWithOwner: 'o/app' } }] : []))
      if (args.startsWith('pr view 5 -R o/app')) return ok(JSON.stringify(PR_META))
      if (args.startsWith('api --paginate repos/o/app/pulls/5/comments'))
        return ok(
          [
            { id: 1, path: 'src/a.ts', line: 2, original_line: 2, side: 'RIGHT', body: 'Why new2?', user: { login: 'alice' } },
            { id: 2, path: 'src/a.ts', line: 2, original_line: 2, side: 'RIGHT', body: 'Because.', user: { login: 'bob' }, in_reply_to_id: 1 },
          ].map(c => JSON.stringify(c)).join('\n') + '\n',
        )
      if (args.startsWith('api graphql') && args.includes('viewerViewedState'))
        return ok(JSON.stringify({ data: { repository: { pullRequest: { files: { nodes: [{ path: 'src/a.ts', viewerViewedState: 'VIEWED' }], pageInfo: { hasNextPage: false, endCursor: '' } } } } } }))
      if (args.startsWith('api graphql') && /markFileAsViewed|unmarkFileAsViewed/.test(args)) {
        viewedCalls.push(/(un)?markFileAsViewed/.exec(args)?.[0] ?? '')
        return ok('{}')
      }
      if (args.startsWith('api -X POST repos/o/app/pulls/5/reviews')) {
        posted.push(e.init?.stdin ?? '')
        return ok(JSON.stringify({ html_url: 'https://github.com/o/app/pull/5#review' }))
      }
      return ok('', 1, `unexpected gh ${args}`)
    }
    if (args === 'remote get-url origin') return cwd === '/w/app' ? ok('git@github.com:o/app.git\n') : ok('', 2)
    if (args.startsWith('fetch --no-tags origin +refs/pull/5/head:refs/change-review/pr-5')) return ok('')
    if (args === 'rev-parse --path-format=absolute --git-common-dir') return ok('/w/app/.git\n')
    if (args === 'rev-parse --show-toplevel') return cwd === WT && worktreeMade ? ok(`${WT}\n`) : cwd === '/w' ? ok('', 128) : ok('', 128)
    if (args.startsWith('worktree add')) {
      worktreeMade = true
      return ok('')
    }
    if (args.startsWith('checkout --quiet --detach')) return ok('')
    if (args === `--git-dir=/w/app/.git worktree remove ${WT}`) return removeFails ? ok('', 128, `fatal: '${WT}' contains modified or untracked files, use --force to delete it`) : ok('')
    if (args.startsWith('--git-dir=/w/app/.git update-ref -d refs/change-review/')) return ok('')
    if (cwd === WT && args === 'merge-base HEAD base5') return ok('mb5\n')
    if (cwd === WT && args.startsWith('diff --name-status -z -M mb5 HEAD')) return ok('M\0src/a.ts\0')
    if (cwd === WT && args.includes('mb5 HEAD -- src/a.ts')) return ok(args.includes('-U1000000') ? PR_WHOLE : PR_DIFF)
    return ok('', 1)
  })
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })

  // A bad argument says what it takes, and lists nothing.
  expect(JSON.stringify(await $.command.run({ command: 'changes', args: 'pr' } as CommandRunInput))).toContain('Name a PR')

  // A Jira link works too, with or without `pr`.
  const run = await $.command.run({ command: 'changes', args: 'https://example.atlassian.net/browse/PROJ-1' } as CommandRunInput)
  expect(JSON.stringify(run)).toContain('Reviewing o/app#5')
  // The search also returns PROJ-12; only the PR whose title holds PROJ-1 itself is opened.
  expect(calls.some(c => c.includes('pr view 9'))).toBe(false)
  expect(calls.some(c => c.startsWith('/w/app$ git worktree add --quiet --detach /w/.change-review/app-pr-5 refs/change-review/pr-5'))).toBe(true)
  // The local clone's branch is never switched.
  expect(calls.some(c => c.startsWith('/w/app$ git checkout'))).toBe(false)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The PR's file, its diff against the PR base, and its label.
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()
  expect(await ui.find({ type: 'Box', text: /^[ +-] new2$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'PROJ-1 | Fix the thing' })).toBeDefined()
  // PR mode links the PR in place of the Compare picker, and the header button says Viewed, as GitHub does.
  expect(await ui.find({ key: 'mode' })).toBeUndefined()
  expect((await ui.find({ key: 'reviewed' }))?.text).toBe('☑ Viewed')
  // GitHub's thread sits under its line, reply after the comment it answers.
  expect(await ui.find({ type: 'Text', text: 'Why new2?' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '↳ @bob' })).toBeDefined()
  // Viewed on GitHub shows as ticked; unticking here unticks it there.
  expect((await ui.find({ key: `rev:${WT}::src/a.ts` }))?.text).toBe('☑')
  await ui.press({ key: `rev:${WT}::src/a.ts` })
  expect((await ui.find({ key: `rev:${WT}::src/a.ts` }))?.text).toBe('☐')
  for (let i = 0; i < 5 && !viewedCalls.length; i++) await ui.find({ key: 'files' })
  expect(viewedCalls).toEqual(['unmarkFileAsViewed'])

  // A line comment, and one on a line outside the PR's diff (here from a finding); Submit review posts only the first.
  await ui.press({ key: 'c:new:2' })
  await ui.input({ key: 'draft', text: 'Name it better' })
  await ui.press({ key: 'whole' })
  await ui.press({ key: 'c:new:6' })
  await ui.input({ key: 'draft', text: 'Far away' })
  await ui.press({ key: 'whole' })
  await ui.press({ key: 'post-open' })
  expect(await ui.find({ type: 'Text', text: 'Submit review on GitHub' })).toBeDefined()
  expect(posted).toHaveLength(0)
  await ui.select({ key: 'event', value: 'REQUEST_CHANGES' })
  await ui.press({ key: 'post' })
  expect(posted).toHaveLength(1)
  const body = JSON.parse(posted[0] ?? '{}')
  expect(body).toEqual({ commit_id: 'head5', event: 'REQUEST_CHANGES', body: '', comments: [{ path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'Name it better' }] })
  expect(await ui.find({ type: 'Text', text: 'Submit review on GitHub' })).toBeUndefined()
  expect(toasts.some(t => t.includes('1 comment is outside the PR'))).toBe(true)
  // The comment GitHub would refuse stays in the pane.
  expect(await ui.find({ key: 'send' })).toBeDefined()

  // A code review's findings land on their lines; one becomes a comment, an unplaceable one is reported.
  const reported = await $.tool.call({
    tool: 'mcp__change-review__show_review_findings',
    findings: [
      { file: 'src/a.ts', line: 2, title: 'new2 is never read', detail: 'Drop it.', severity: 'important' },
      { file: 'nope.ts', line: 1, title: 'x' },
      { file: '../../../etc/passwd', line: 1, title: 'climbs out' },
      { file: `${WT}/../../secret.ts`, line: 1, title: 'climbs out too' },
      { file: '/etc/hosts', line: 1, title: 'outside every repo' },
    ],
  } as never)
  expect(JSON.stringify(reported)).toContain('Shown 1 finding')
  for (const missed of ['nope.ts:1', '../../../etc/passwd:1', 'secret.ts:1', '/etc/hosts:1']) expect(JSON.stringify(reported)).toContain(missed)
  expect(await ui.find({ type: 'Text', text: 'climbs out' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'new2 is never read' })).toBeDefined()
  const fid = (await ui.findAll({ type: 'Button' })).find(b => /^fadd:/.test(b.key ?? ''))?.key ?? ''
  await ui.press({ key: fid })
  expect((await ui.findAll({ type: 'Button' })).some(b => /^fadd:/.test(b.key ?? ''))).toBe(false)
  expect(await ui.find({ type: 'Text', text: 'new2 is never read\n\nDrop it.' })).toBeDefined()
  expect(await ui.find({ key: 'send' })).toBeDefined()

  // `pr done` keeps a checkout with unposted comments, then one git refuses to remove (local edits), then removes it.
  let done = JSON.stringify(await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput))
  expect(done).toContain('2 unposted comments')
  expect(calls.some(c => c.includes('worktree remove'))).toBe(false)
  await ui.press({ key: 'clear' })
  done = JSON.stringify(await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput))
  expect(done).toContain('contains modified or untracked files')
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()
  removeFails = false
  done = JSON.stringify(await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput))
  expect(done).toContain('Removed the checkout of app#5')
  expect(calls.filter(c => c.includes('update-ref -d'))).toHaveLength(2)
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Why new2?' })).toBeUndefined()
  expect(JSON.stringify(await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput))).toContain('No pull request is open')
  await ui.unmount()
})

test('long code lines are whole text the surface wraps; Go to opens their chips', async ($, on) => {
  const LONG = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ')
  const diff = `diff --git a/a.ts b/a.ts\n@@ -1,1 +1,1 @@\n-${LONG}\n+${LONG} callMe(x)\n`
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
    if (args.startsWith('status')) return ok(' M a.ts\0')
    if (args === 'branch --show-current') return ok('main\n')
    if (args.includes('-- a.ts')) return ok(diff)
    if (args.startsWith('grep') && args.includes('callMe')) return ok('b.ts:7:function callMe(x) {\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  for (const layout of ['split', 'unified']) {
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    // The line wraps between its runs: nothing cut, and each name is its own one-word button, never a whole line.
    const line = (await ui.findAll({ type: 'Box' })).find(b => b.text === `+ ${LONG} callMe(x)` && b.props.flexWrap)
    expect(line?.props.flexWrap).toBe('wrap')
    // The desktop has no line-wide Go to: the words are the buttons.
    expect(await ui.find({ key: 'p:new:1' })).toBeUndefined()
    expect((await ui.findAll({ type: 'Text' })).some(t => t.props.wrap && /word/.test(t.text))).toBe(false)
    expect((await ui.findAll({ type: 'Button' })).filter(b => /word/.test(b.text)).every(b => /^word\d+$/.test(b.text))).toBe(true)
    await ui.unmount()
    // The terminal, with no pointer to hover, always shows Go to; it opens the line's chips.
    const term = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await term.press({ key: 'p:new:1' })
    expect(await term.find({ key: 'def:callMe' })).toBeDefined()
    await term.press({ key: 'pclose' })
    if (layout === 'split') await term.press({ key: 'layout' })
    await term.unmount()
  }
})

test('a file whose only change is its line endings is not listed, and diffs ignore CR at line end', async ($, on) => {
  const argsSeen: string[] = []
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    argsSeen.push(args)
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
    // crlf.ts, mode.sh and real.ts are modified; git says only real.ts has content changes and mode.sh only a mode change.
    if (args.startsWith('status')) return ok(' M crlf.ts\0 M mode.sh\0 M real.ts\0?? new.txt\0')
    if (args === 'diff --ignore-cr-at-eol --numstat -z HEAD') return ok('1\t1\treal.ts\x000\t0\tmode.sh\0')
    if (args === 'branch --show-current') return ok('main\n')
    if (args.includes('-- real.ts')) return ok('diff --git a/real.ts b/real.ts\n@@ -1 +1 @@\n-a\n+b\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: `file:${ROOT}::crlf.ts` })).toBeUndefined()
  expect(await ui.find({ key: `file:${ROOT}::mode.sh` })).toBeDefined()
  expect(await ui.find({ key: `file:${ROOT}::real.ts` })).toBeDefined()
  expect(await ui.find({ key: `file:${ROOT}::new.txt` })).toBeDefined()
  await ui.press({ key: `file:${ROOT}::real.ts` })
  expect(argsSeen.filter(a => a.includes('-- real.ts')).every(a => a.includes('--ignore-cr-at-eol'))).toBe(true)
  expect(argsSeen.some(a => a.includes('-- real.ts'))).toBe(true)
  await ui.unmount()
})

function folderGit(argv: readonly string[], cwd: string) {
  const args = argv.slice(2).join(' ')
  const ok = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
  const repo = /^\/w\/(r\d+)/.exec(cwd)?.[0]
  if (args === 'rev-parse --show-toplevel') return repo ? ok(`${repo}\n`) : ok('', 128)
  // Even-numbered repos have changes, odd ones are clean.
  if (args.startsWith('status')) return ok(repo && Number(repo.slice(4)) % 2 === 0 ? ' M f.ts\0' : '')
  if (args === 'branch --show-current') return ok('main\n')
  return ok('', 1)
}

function setUpFolder(on: Parameters<Extract<Parameters<typeof test>[1], (...a: never[]) => unknown>>[1], count: number) {
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w' }))
  on('fs.list', () => ({ value: Array.from({ length: count }, (_, i) => ({ name: `r${i}`, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })) }))
  on('fs.exists', () => ({ value: true }))
  on('process.run', (_, e) => ({ value: folderGit(e.argv, e.init?.cwd ?? '/w') }))
  // An edit under r8 is refused.
  on('tool.call', (_, e) => (JSON.stringify(e).includes('/w/r8/') ? { result: {}, isError: true } : { result: {} }))
}

const repoHeaders = async (ui: { findAll: (q: { type: string }) => Promise<{ key: string | undefined }[]> }) =>
  (await ui.findAll({ type: 'Button' })).flatMap(b => (b.key?.startsWith('repo:') ? [b.key.slice(5)] : []))

test('by default the pane lists only the repos Claude changed in this session, all at once', async ($, on) => {
  setUpFolder(on, 10)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })

  // Nothing edited yet, and the session folder is no repo: every changed repo in it is listed instead of nothing.
  const none = await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  expect(JSON.stringify(none)).toContain('lists every changed repo here')
  expect(JSON.stringify(none)).toContain('5 of 10 repos')
  const first = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await repoHeaders(first)).toEqual(['/w/r0', '/w/r2', '/w/r4', '/w/r6', '/w/r8'])
  expect(await first.find({ key: 'file:/w/r0::f.ts' })).toBeDefined()
  await first.unmount()

  await $.tool.call({ tool: 'Edit', file_path: '/w/r4/src/x.ts', old_string: 'a', new_string: 'b' })
  await $.tool.call({ tool: 'Write', file_path: '/w/r4/y.ts', content: 'z' })
  await $.tool.call({ tool: 'Edit', file_path: '/w/r6/z.ts', old_string: 'a', new_string: 'b' })
  // A refused edit changes nothing.
  await $.tool.call({ tool: 'Edit', file_path: '/w/r8/q.ts', old_string: 'a', new_string: 'b' })

  const run = await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  expect(JSON.stringify(run)).toContain('2 repos changed in this session')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await repoHeaders(ui)).toEqual(['/w/r4', '/w/r6'])
  // Both repos' files are listed together, no picking needed.
  expect(await ui.find({ key: 'file:/w/r4::f.ts' })).toBeDefined()
  expect(await ui.find({ key: 'file:/w/r6::f.ts' })).toBeDefined()

  // A repo Claude touches while the pane is open joins the list.
  await $.tool.call({ tool: 'Edit', file_path: '/w/r2/n.ts', old_string: 'a', new_string: 'b' })
  expect(await repoHeaders(ui)).toEqual(['/w/r4', '/w/r6', '/w/r2'])
  // And the note counts it.
  expect(await ui.find({ type: 'Text', text: /^3 repos changed in this session\.$/ })).toBeDefined()

  // Folding a repo hides its files.
  await ui.press({ key: 'repo:/w/r6' })
  expect(await ui.find({ key: 'file:/w/r6::f.ts' })).toBeUndefined()
  await ui.unmount()
})

test('/changes all lists every changed repo, however many, and the pane still draws', async ($, on) => {
  setUpFolder(on, 400)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  const run = await $.command.run({ command: 'changes', args: 'all' } as CommandRunInput)
  expect(JSON.stringify(run)).toContain('200 of 400 repos')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Only a page of the tree is drawn; the arrows move to the rest.
  const drawn = (await repoHeaders(ui)).length
  expect(drawn).toBeGreaterThan(10)
  expect(drawn).toBeLessThan(150)
  // The files panel's own arrows move its list, and stop at the top.
  const firstHeader = async () => (await repoHeaders(ui))[0]
  expect(await firstHeader()).toBe('/w/r0')
  await ui.press({ key: 'tree-down' })
  expect(await firstHeader()).not.toBe('/w/r0')
  await ui.press({ key: 'tree-up' })
  await ui.press({ key: 'tree-up' })
  expect(await firstHeader()).toBe('/w/r0')
  // Many repos start folded except the first, whose file is open.
  expect(await ui.find({ key: 'file:/w/r0::f.ts' })).toBeDefined()
  expect(await ui.find({ key: 'file:/w/r2::f.ts' })).toBeUndefined()
  await ui.unmount()
})

test('long lines are cut to fit each side', () => {
  expect(clip('short', 10)).toBe('short')
  expect(clip('abcdefghijkl', 6)).toBe('abcde…')
  expect(clip('\tx', 10)).toBe('  x')
})

test('side by side fits a docked pane, the file tree folds away, and a very narrow pane falls back to unified', async ($, on) => {
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => ({ value: fakeGit(e.argv) }))
  on('tool.call', () => ({ result: {} }))

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)

  // A typical docked width: side by side with the tree showing.
  const docked = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 90 }, surface: 'desktop' })
  expect(await docked.find({ key: 'c:new:1:l' })).toBeDefined()
  expect(await docked.find({ type: 'Text', text: /Too narrow/ })).toBeUndefined()
  // Line numbers are drawn as their own text, the +/- mark beside the code.
  expect(await docked.find({ type: 'Text', text: /^2$/ })).toBeDefined()
  expect(await docked.find({ type: 'Box', text: /^[ +-] new2$/ })).toBeDefined()
  expect(await docked.find({ type: 'Box', text: /^[ +-] old2$/ })).toBeDefined()
  // No full-window button any more.
  expect(await docked.find({ key: 'full' })).toBeUndefined()

  // "◂ Hide" in the Files header folds the panel; "▸ Show files" atop the code brings it back.
  expect((await docked.find({ key: 'files' }))?.text).toBe('◂ Hide')
  await docked.press({ key: 'files' })
  expect(await docked.find({ key: `file:${ROOT}::src/a.ts` })).toBeUndefined()
  expect((await docked.find({ key: 'files' }))?.text).toBe('▸ Show files')
  await docked.press({ key: 'files' })
  expect(await docked.find({ key: `file:${ROOT}::src/a.ts` })).toBeDefined()
  await docked.unmount()

  // Very narrow: unified, and it says why.
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 50 }, surface: 'desktop' })
  expect(await narrow.find({ type: 'Text', text: /Too narrow for side by side/ })).toBeDefined()
  expect(await narrow.find({ key: 'c:new:1:l' })).toBeUndefined()
  expect(await narrow.find({ key: 'c:new:2' })).toBeDefined()
  await narrow.unmount()
})

test('whole file: the full source around the change, opened at the page holding it', async ($, on) => {
  // A 200-line file whose line 150 changed.
  const lines = Array.from({ length: 200 }, (_, i) => (i === 149 ? '-before150\n+after150' : ` line${i + 1}`)).join('\n')
  const whole = `--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,200 +1,200 @@\n${lines}\n`
  const short = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -147,7 +147,7 @@\n line147\n line148\n line149\n-before150\n+after150\n line151\n line152\n line153\n'
  const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    if (args === 'rev-parse --show-toplevel') return { value: ok(`${ROOT}\n`) }
    if (args.startsWith('status')) return { value: ok(' M src/a.ts\0') }
    if (args === 'branch --show-current') return { value: ok('main\n') }
    if (args.includes('-- src/a.ts')) return { value: ok(args.includes('-U1000000') ? whole : short) }
    return { value: { ...ok(''), exitCode: 1 } }
  })
  on('tool.call', () => ({ result: {} }))

  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // Changes only: three lines of context, nothing from the top of the file.
  expect(await ui.find({ type: 'Text', text: /line148$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /line100$/ })).toBeUndefined()

  // Whole file: the code opens at the page holding the change, one page of rows drawn.
  await ui.press({ key: 'whole' })
  expect(await ui.find({ type: 'Box', text: /^[ +-] after150$/ })).toBeDefined()
  expect(await ui.find({ type: 'Box', text: /^[ +-] line147$/ })).toBeDefined()
  expect(await ui.find({ type: 'Box', text: /^[ +-] line1$/ })).toBeUndefined()
  // Side by side draws each line on both sides, so a page of 150 rows holds up to 300 line texts.
  const lineTexts = (await ui.findAll({ type: 'Box' })).filter(b => /^[ +-] (line|after|before)\w*$/.test(b.text) && b.props.flexWrap === 'wrap').length
  expect(lineTexts).toBeLessThanOrEqual(300)
  expect(lineTexts).toBeGreaterThan(100)

  // The arrows under the code move it a page at a time and stop at the ends.
  const firstShown = async () => Number(/Lines (\d+)/.exec((await ui.find({ type: 'Text', text: /^Lines \d+/ }))?.text ?? '')?.[1])
  const atChange = await firstShown()
  await ui.press({ key: 'up' })
  expect(await firstShown()).toBeLessThan(atChange)
  for (let i = 0; i < 10; i++) await ui.press({ key: 'up' })
  expect(await firstShown()).toBe(1)
  expect(await ui.find({ type: 'Box', text: /^[ +-] line1$/ })).toBeDefined()
  for (let i = 0; i < 10; i++) await ui.press({ key: 'down' })
  expect(await ui.find({ type: 'Box', text: /^[ +-] line200$/ })).toBeDefined()
  for (let i = 0; i < 5; i++) await ui.press({ key: 'up' })
  for (let i = 0; i < 2; i++) await ui.press({ key: 'down' })

  // Comments work on any line of the whole file, including unchanged ones.
  await ui.press({ key: (await ui.findAll({ type: 'Button' })).find(b => /^c:new:\d+$/.test(b.key ?? ''))?.key ?? 'none' })
  expect(await ui.find({ key: 'draft' })).toBeDefined()
  await ui.press({ key: 'cancel' })

  // The unified layout jumps to the change too.
  await ui.press({ key: 'layout' })
  expect(await ui.find({ type: 'Box', text: /^[ +-] after150$/ })).toBeDefined()

  // Back to changes only.
  await ui.press({ key: 'whole' })
  expect(await ui.find({ type: 'Text', text: /line100$/ })).toBeUndefined()
  await ui.unmount()
})

test('the code and tree pages: what fits and how far they go', () => {
  // Ten rows of height 1 in a window of 4: start clamps so the last rows fill the bottom.
  expect(fitWindow(Array(10).fill(1), 0, 4)).toEqual({ start: 0, end: 4, maxTop: 6 })
  expect(fitWindow(Array(10).fill(1), 99, 4)).toEqual({ start: 6, end: 10, maxTop: 6 })
  expect(fitWindow(Array(3).fill(1), 2, 4)).toEqual({ start: 0, end: 3, maxTop: 0 })
  // A tall comment counts at its height; a row taller than the window still shows alone.
  expect(fitWindow([1, 5, 1], 0, 4)).toEqual({ start: 0, end: 1, maxTop: 2 })
  expect(fitWindow([9], 0, 4)).toEqual({ start: 0, end: 1, maxTop: 0 })

  expect(firstChangeIndex(toRows(['@@ -1,3 +1,3 @@\n a\n-b\n+c']))).toBe(2)
  expect(firstChangeIndex(toSplit(toRows(['@@ -1,3 +1,3 @@\n a\n-b\n+c'])))).toBe(2)
})

test('a review command or prompt puts the findings rule on the next answered tool call; a review Skill call always carries it', async ($, on) => {
  on('command.run', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', (_, e) => (JSON.stringify(e).includes('broken') ? { result: {}, isError: true } : { result: {} }))
  const rule = /show_review_findings/
  const ruled = async (call: object) => (((await $.tool.call(call as never)).context ?? []) as readonly string[]).some(c => rule.test(c))
  const bash = { tool: 'Bash', command: 'git diff' }
  const submit = (text: string, extra: object = {}) => $.prompt.submit({ text, wait: false, origin: { kind: 'user' }, ...extra } as never)

  expect(await ruled(bash)).toBe(false)
  await $.command.run({ command: 'mattpocock-skills:code-review', args: '' } as never)
  await submit('', { command: { name: 'mattpocock-skills:code-review', args: '' } })
  expect(await ruled({ tool: 'Bash', command: 'broken' })).toBe(false)
  expect(await ruled(bash)).toBe(true)
  expect(await ruled(bash)).toBe(false)

  await $.command.run({ command: 'tdd', args: 'review later' } as never)
  expect(await ruled(bash)).toBe(false)

  await submit('please review PR 12')
  await submit('review this', { isMeta: true })
  expect(await ruled(bash)).toBe(true)
  await submit('please review PR 12')
  await submit('fix the build')
  expect(await ruled(bash)).toBe(false)

  expect(await ruled({ tool: 'Skill', skill: 'ponytail:ponytail-review' })).toBe(true)
  expect(await ruled({ tool: 'Skill', skill: 'tdd' })).toBe(false)
  expect(await ruled({ tool: 'Skill', skill: 'broken-review' })).toBe(false)
})

test('a review before /changes: findings wait for their repo, and a review that never sent them is asked once', async ($, on) => {
  const submitted: string[] = []
  const clock = mock.clock(on)
  let cwd = '/w'
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: seen(e).includes(`${ROOT}/src/a.ts`) }))
  on('process.run', (_, e) => {
    const outside = JSON.stringify(e).includes('"cwd":"/w') && e.argv.includes('rev-parse')
    return { value: outside ? { exitCode: 128, stdout: '', stderr: 'not a repo', isStdoutTruncated: false, isStderrTruncated: false } : fakeGit(e.argv) }
  })
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('command.run', () => ({}))
  on('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  const asks = () => submitted.filter(t => /from earlier in this session/.test(t)).length

  // A relative path with nothing listed and the session outside any repo is kept, then placed by /changes.
  const early = JSON.stringify(await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: 'src/a.ts', line: 2, title: 'kept for later' }] } as never))
  expect(early).toContain('Shown 0 findings')
  expect(early).toContain('kept until /changes lists it')
  cwd = ROOT
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'kept for later' })).toBeDefined()
  expect(asks()).toBe(0)
  await ui.unmount()

  // A review that never sent its findings: the next /changes asks Claude for them, once.
  await $.command.run({ command: 'mattpocock-skills:code-review', args: '' } as CommandRunInput)
  await $.tool.call({ tool: 'Bash', command: 'git diff' } as never)
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  await clock.advance(200)
  expect(asks()).toBe(1)
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  await clock.advance(200)
  expect(asks()).toBe(1)

  // A review whose findings did reach the pane is not asked again.
  await $.command.run({ command: 'ponytail:ponytail-review', args: '' } as CommandRunInput)
  await $.tool.call({ tool: 'Bash', command: 'git diff' } as never)
  await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: `${ROOT}/src/a.ts`, line: 1, title: 'absolute path' }] } as never)
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  await clock.advance(200)
  expect(asks()).toBe(1)

  // A review that reports through ReportFindings on its first call is not asked again either.
  await $.command.run({ command: 'mattpocock-skills:code-review', args: '' } as CommandRunInput)
  await $.tool.call({ tool: 'ReportFindings', findings: [{ file: 'src/a.ts', line: 3, summary: 'reported', failure_scenario: 'x' }] } as never)
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  await clock.advance(200)
  expect(asks()).toBe(1)
  expect(toasts.some(t => t.includes('Could not ask'))).toBe(false)

  // A path that climbs out of its repo is rejected, not kept for later.
  const climbing = JSON.stringify(await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: '../../etc/passwd', line: 1, title: 'x' }] } as never))
  expect(climbing).toContain('climbs out of its repo): ../../etc/passwd:1')
  expect(climbing).not.toContain('kept until')
})

test('prRef: the PR a review prompt or command names', () => {
  expect(prRef('review https://github.com/o/app/pull/5 please')).toBe('https://github.com/o/app/pull/5')
  expect(prRef('review o/app#5')).toBe('o/app#5')
  expect(prRef('review PR #5')).toBe('#5')
  expect(prRef('review pr 5')).toBe('#5')
  expect(prRef('review pull request 5')).toBe('#5')
  expect(prRef('review #5')).toBe('#5')
  expect(prRef('ultra 5', true)).toBe('#5')
  expect(prRef('low --max-findings 3 16', true)).toBe('#16')
  expect(prRef('--max-findings=3', true)).toBe('')
  expect(prRef('--fix 16', true)).toBe('#16')
  expect(prRef('review my changes')).toBe('')
  expect(prRef('review the UTF-8 and SHA-256 handling for CVE-2024-1234')).toBe('')
  expect(prRef('review the last 5 commits')).toBe('')
  expect(prRef('review PROJ-123')).toBe('PROJ-123')
  expect(prRef('https://example.atlassian.net/browse/PROJ-4242', true)).toBe('PROJ-4242')
  expect(prRef('review my changes')).toBe('')
})

test("findings of a PR review open that PR's checkout, not the session's local changes", async ($, on) => {
  const calls: string[] = []
  const toasts: string[] = []
  let worktreeMade = false
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__change-review__${(e as { name: string }).name}` } }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', (_, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w/app' }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: seen(e).includes(`${WT}/src/a.ts`) }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.run', () => ({}))
  on('tool.call', () => ({ result: {} }))
  on('process.run', (_, e) => {
    const [cmd = '', ...rest] = e.argv
    const args = rest.filter(a => a !== '--no-pager').join(' ')
    const cwd = e.init?.cwd ?? ''
    calls.push(`${cwd}$ ${cmd} ${args}`)
    const ok = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (cmd === 'gh') {
      if (args === 'repo view --json nameWithOwner') return ok(JSON.stringify({ nameWithOwner: 'o/app' }))
      if (args.startsWith('pr view 5 -R o/app')) return ok(JSON.stringify(PR_META))
      if (args.startsWith('api --paginate repos/o/app/pulls/5/comments')) return ok('')
      if (args.startsWith('api graphql')) return ok(JSON.stringify({ data: { repository: { pullRequest: { files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: '' } } } } } }))
      return ok('', 1, 'no such PR')
    }
    if (args === 'rev-parse --show-toplevel') return cwd === WT && worktreeMade ? ok(`${WT}\n`) : cwd.startsWith('/w/app') ? ok('/w/app\n') : ok('', 128)
    if (args === 'remote get-url origin') return cwd === '/w/app' ? ok('git@github.com:o/app.git\n') : ok('', 2)
    if (args.startsWith('fetch --no-tags origin +refs/pull/5/head')) return ok('')
    if (args.startsWith('worktree add')) {
      worktreeMade = true
      return ok('')
    }
    if (args.startsWith('checkout --quiet --detach')) return ok('', checkoutFails ? 1 : 0, checkoutFails ? 'checkout broke' : '')
    if (cwd === WT && args === 'merge-base HEAD base5') return ok('mb5\n')
    if (cwd === WT && args.startsWith('diff --name-status -z -M mb5 HEAD')) return ok('M\0src/a.ts\0')
    if (cwd === WT && args.includes('mb5 HEAD -- src/a.ts')) return ok(PR_DIFF)
    if (cwd === '/w/app' && args.startsWith('status')) return ok(' M local.ts\0')
    return ok('', 1)
  })
  let checkoutFails = false
  await $.session.start({ cwd: '/w/app', surface: 'desktop', isInteractive: true })
  const prViews = () => calls.filter(c => c.includes('gh pr view')).length

  // The review prompt names the PR; the findings, read from the local clone, do not.
  await $.prompt.submit({ text: 'please review PR #5', wait: false, origin: { kind: 'user' } } as never)
  await $.tool.call({ tool: 'Bash', command: 'gh pr diff 5' } as never)
  // The plugin's own ask for findings mentions a review but must not forget the PR.
  await $.prompt.submit({ text: 'Show the findings of the code review from earlier in this session', wait: false, origin: { kind: 'plugin', name: 'change-review' } } as never)
  const shown = JSON.stringify(await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: '/w/app/src/a.ts', line: 2, title: 'new2 is never read' }] } as never))
  expect(shown).toContain('Shown 1 finding')
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()
  expect(await ui.find({ key: 'file:/w/app::local.ts' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'new2 is never read' })).toBeDefined()
  expect(prViews()).toBe(1)

  // Plain /changes after the PR review stays on the PR and its findings, without fetching it again.
  expect(JSON.stringify(await $.command.run({ command: 'changes', args: '' } as CommandRunInput))).toContain('Reviewing o/app#5')
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()
  expect(await ui.find({ key: 'file:/w/app::local.ts' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'new2 is never read' })).toBeDefined()
  expect(prViews()).toBe(1)

  // The PR already listed is not checked out again; the explicit pr wins over the remembered one.
  await $.tool.call({ tool: 'mcp__change-review__show_review_findings', pr: 'https://github.com/o/app/pull/5', findings: [{ file: 'src/a.ts', line: 3, title: 'again' }] } as never)
  expect(prViews()).toBe(1)

  // A PR that can't be opened says so, and the findings still land where they can.
  const failed = JSON.stringify(await $.tool.call({ tool: 'mcp__change-review__show_review_findings', pr: 'o/app#99', findings: [{ file: 'src/a.ts', line: 1, title: 'still placed' }] } as never))
  expect(failed).toContain('Shown 1 finding')
  expect(toasts.some(t => t.includes('Could not open o/app#99'))).toBe(true)
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()

  // ReportFindings from a review command naming a PR number opens it too.
  await ui.unmount()
  await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput)
  const before = prViews()
  // After `pr done`, plain /changes is back to local changes.
  expect(JSON.stringify(await $.command.run({ command: 'changes', args: '' } as CommandRunInput))).not.toContain('Reviewing')
  expect(prViews()).toBe(before)
  await $.command.run({ command: 'code-review', args: 'ultra 5' } as CommandRunInput)
  await $.tool.call({ tool: 'ReportFindings', findings: [{ file: 'src/a.ts', line: 2, summary: 'reported', failure_scenario: 'x' }] } as never)
  expect(prViews()).toBe(before + 1)

  // A PR review whose findings never reached the pane: plain /changes opens that PR, not local changes.
  await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput)
  await $.prompt.submit({ text: 'review PR #5', wait: false, origin: { kind: 'composer' } } as never)
  const opened = JSON.stringify(await $.command.run({ command: 'changes', args: '' } as CommandRunInput))
  expect(opened).toContain('Reviewing o/app#5')
  expect(opened).toContain('pr done goes back')
  expect(prViews()).toBe(before + 2)

  // If the reviewed PR can't be opened again, plain /changes says so and shows local changes.
  await $.command.run({ command: 'changes', args: 'pr done' } as CommandRunInput)
  await $.prompt.submit({ text: 'review PR #5', wait: false, origin: { kind: 'composer' } } as never)
  checkoutFails = true
  const fell = JSON.stringify(await $.command.run({ command: 'changes', args: '' } as CommandRunInput))
  expect(fell).toContain('Could not open #5 from the last review')
  expect(fell).toContain('checkout broke')
})

test('a review of a ticket opens its PRs from your clone beside the session repo, once', async ($, on) => {
  const calls: string[] = []
  let worktreeMade = false
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__change-review__${(e as { name: string }).name}` } }) as never)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/w/ui' }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: seen(e).includes(`${WT}/src/a.ts`) }))
  on('command.run', () => ({}))
  on('tool.call', () => ({ result: {} }))
  on('process.run', (_, e) => {
    const [cmd = '', ...rest] = e.argv
    const args = rest.filter(a => a !== '--no-pager').join(' ')
    const cwd = e.init?.cwd ?? ''
    calls.push(`${cwd}$ ${cmd} ${args}`)
    const ok = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (cmd === 'gh') {
      if (args === 'api user --jq .login') return ok('me\n')
      if (args === 'api --paginate user/orgs --jq .[].login') return ok('o\n')
      if (args.startsWith('search prs PROJ-1')) return ok(JSON.stringify([{ number: 5, title: 'PROJ-1 | Fix the thing', state: 'OPEN', repository: { nameWithOwner: 'o/app' } }, { number: 7, title: 'PROJ-1 | Other side', state: 'OPEN', repository: { nameWithOwner: 'o/other' } }]))
      if (args.startsWith('search prs PROJ-2')) return ok('[]')
      if (args.startsWith('pr view 7 -R o/other')) return ok(JSON.stringify({ ...PR_META, number: 7, url: 'https://github.com/o/other/pull/7', title: 'PROJ-1 | Other side' }))
      if (args.startsWith('pr view 5 -R o/app')) return ok(JSON.stringify(PR_META))
      if (args.startsWith('api --paginate')) return ok('')
      if (args.startsWith('api graphql')) return ok(JSON.stringify({ data: { repository: { pullRequest: { files: { nodes: [], pageInfo: { hasNextPage: false, endCursor: '' } } } } } }))
      return ok('', 1, `unexpected gh ${args}`)
    }
    if (args === 'rev-parse --show-toplevel') return cwd === WT && worktreeMade ? ok(`${WT}\n`) : cwd.startsWith('/w/ui') ? ok('/w/ui\n') : ok('', 128)
    if (args === 'remote get-url origin') return cwd === '/w/app' ? ok('git@github.com:o/app.git\n') : cwd === '/w/ui' ? ok('git@github.com:o/ui.git\n') : ok('', 2)
    if (args.startsWith('fetch --no-tags origin +refs/pull/5/head')) return ok('')
    if (args.startsWith('worktree add')) {
      worktreeMade = true
      return ok('')
    }
    if (cwd === WT && args === 'merge-base HEAD base5') return ok('mb5\n')
    if (cwd === WT && args.startsWith('diff --name-status -z -M mb5 HEAD')) return ok('M\0src/a.ts\0')
    if (cwd === WT && args.includes('mb5 HEAD -- src/a.ts')) return ok(PR_DIFF)
    return ok('', 1)
  })
  await $.session.start({ cwd: '/w/ui', surface: 'desktop', isInteractive: true })

  await $.command.run({ command: 'code-review', args: 'https://example.atlassian.net/browse/PROJ-1' } as CommandRunInput)
  await $.tool.call({ tool: 'ReportFindings', findings: [{ file: 'src/a.ts', line: 2, summary: 'new2 is never read', failure_scenario: 'x' }] } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: `file:${WT}::src/a.ts` })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'new2 is never read' })).toBeDefined()
  // The clone beside the session's repo is used; nothing is cloned.
  expect(calls.some(c => c.startsWith('/w/app$ git worktree add'))).toBe(true)
  expect(calls.some(c => c.includes('repo clone o/app'))).toBe(false)
  // The ticket's other PR could not be checked out (no clone, and cloning fails): that is said, not swallowed.
  expect(toasts.some(t => t.includes('Could not open PROJ-1') && t.includes('o/other#7'))).toBe(true)

  // More findings for the same ticket don't open its PRs again.
  await $.tool.call({ tool: 'mcp__change-review__show_review_findings', pr: 'PROJ-1', findings: [{ file: 'src/a.ts', line: 3, title: 'again' }] } as never)
  expect(calls.filter(c => c.includes('search prs')).length).toBe(1)
  // Your own account and your organizations, never all of GitHub.
  expect(calls.find(c => c.includes('search prs'))).toContain('--owner me --owner o')

  // A key the prompt named that has no PR stays quiet; the findings land where they can.
  const before = toasts.length
  await $.prompt.submit({ text: 'review PROJ-2 please', wait: false, origin: { kind: 'composer' } } as never)
  expect(JSON.stringify(await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: 'src/a.ts', line: 1, title: 'quiet' }] } as never))).toContain('Shown 1 finding')
  expect(toasts.slice(before).some(t => t.includes('Could not open'))).toBe(false)
  // Nor does an issue number the prompt named that is no PR.
  await $.prompt.submit({ text: 'review the fix for #404', wait: false, origin: { kind: 'composer' } } as never)
  await $.tool.call({ tool: 'mcp__change-review__show_review_findings', findings: [{ file: 'src/a.ts', line: 1, title: 'quiet too' }] } as never)
  expect(toasts.slice(before).some(t => t.includes('Could not open'))).toBe(false)
  await ui.unmount()
})

test("a partial clone of the plugin's own is made whole before a PR checkout", async ($, on) => {
  const calls: string[] = []
  const own = '/h/.claude/change-review/clones/o/app'
  let refetchFails = true
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/x' }))
  on('process.run', (_, e) => {
    const [cmd = '', ...rest] = e.argv
    const args = rest.filter(a => a !== '--no-pager').join(' ')
    const cwd = e.init?.cwd ?? ''
    calls.push(`${cwd}$ ${cmd} ${args}`)
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (cmd === 'gh') return args.startsWith('pr view 5 -R o/app') ? ok(JSON.stringify(PR_META)) : ok('', 1)
    if (cmd === 'printenv') return ok('/h\n')
    if (args === 'remote get-url origin') return cwd === own ? ok('https://github.com/o/app.git\n') : ok('', 2)
    if (args === 'rev-parse --show-toplevel') return ok('', 128)
    if (cwd === own && args === 'config --get remote.origin.promisor') return calls.some(c => c.includes('--unset remote.origin.promisor')) ? ok('', 1) : ok('true\n')
    if (args.startsWith('fetch --refetch')) return refetchFails ? ok('', 128) : ok('')
    return ok('')
  })
  await $.session.start({ cwd: '/x', surface: 'desktop', isInteractive: true })
  // A failed full fetch keeps the clone marked partial, so the next run repairs it again.
  expect(JSON.stringify(await $.command.run({ command: 'changes', args: 'pr o/app#5' } as CommandRunInput))).toContain('fetch --refetch failed')
  expect(calls.some(c => c.includes('--unset remote.origin.promisor'))).toBe(false)
  refetchFails = false
  await $.command.run({ command: 'changes', args: 'pr o/app#5' } as CommandRunInput)
  expect(calls.filter(c => c.includes('fetch --refetch')).length).toBe(2)
  expect(calls.some(c => c.startsWith(`${own}$ git worktree add`))).toBe(true)
  expect(calls.some(c => c.includes('repo clone'))).toBe(false)
  await $.command.run({ command: 'changes', args: 'pr o/app#5' } as CommandRunInput)
  expect(calls.filter(c => c.includes('fetch --refetch')).length).toBe(2)
})

// An in-memory repo for the definition lookup: files by repo-relative path.
function memRepo(files: Record<string, string>): DefIO {
  return {
    read: async path => files[path.replace(/^\/r\//, '')] ?? '',
    exists: async path => path.replace(/^\/r\//, '') in files,
    grepWord: async (_, name) =>
      Object.entries(files).flatMap(([file, text]) =>
        text.split('\n').flatMap((t, i) => (new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(t) ? [{ file, line: i + 1, text: t }] : [])),
      ),
    files: async () => Object.keys(files),
  }
}

test('definition helpers: declarations, receivers, argument counts', () => {
  expect(declKind('java', '    public Video findById(long id) {', 'findById')).toBe('func')
  expect(declKind('java', '        return videoDao.findById(id);', 'findById')).toBe('')
  expect(declKind('java', '        throw new NotFoundException(id);', 'NotFoundException')).toBe('')
  expect(declKind('java', 'public class VideoService extends AbstractService {', 'VideoService')).toBe('type')
  expect(declKind('java', '    private final VideoDao videoDao;', 'videoDao')).toBe('var')
  expect(declKind('ts', 'export function useInputFieldState<T>(', 'useInputFieldState')).toBe('func')
  expect(declKind('ts', '  const [published, setPublished] = useState(false)', 'setPublished')).toBe('var')
  expect(declKind('ts', '  const [activeScope, activeDate] = parse(value)', 'activeScope')).toBe('var')
  expect(declKind('ts', '  setPublished(true)', 'setPublished')).toBe('')
  expect(declKind('ts', 'export default function Trim({ id, isReadOnly }: TrimProps) {', 'isReadOnly')).toBe('var')
  expect(declKind('ts', '  return <Trim isReadOnly={isReadOnly} />', 'isReadOnly')).toBe('')
  expect(declKind('kotlin', '    suspend fun load(id: Long): Video {', 'load')).toBe('func')
  expect(receiverOf('    videoDao.findById(id)', 14)).toBe('videoDao')
  expect(receiverOf('    findById(id)', 5)).toBe('')
  expect(receiverOf('    get().findById(id)', 11)).toBe('?')
  expect(argCount('foo(a, map(b, c), "x,y")', 3)).toBe(3)
  expect(argCount('foo()', 3)).toBe(0)
  expect(argCount('foo(Map<String, Long> m, int x) {', 3)).toBe(2)
  expect(argCount('foo(a,', 3)).toBe(-1)
})

test('definition lookup: field types, supertypes, overloads, static imports, constructors (Java)', async () => {
  const io = memRepo({
    'app/web/VideoResource.java': [
      'package app.web;',
      'import app.core.VideoService;',
      'import static app.core.Limits.MAX;',
      'class VideoResource {',
      '  private final VideoService videoService;',
      '  void get(long id) {',
      '    videoService.findById(id);',
      '    videoService.findById(id, true);',
      '    videoService.audit(id);',
      '    int m = MAX;',
      '    new Video(1, "a");',
      '    VideoDto dto = load();',
      '    videoService.toEntity(dto);',
      '  }',
      '}',
    ].join('\n'),
    'app/core/VideoService.java': 'package app.core;\npublic class VideoService extends BaseService {\n  public Video findById(long id) {\n  }\n  public Video findById(long id, boolean deep) {\n  }\n  Entity toEntity(UserDto dto);\n  Entity toEntity(VideoDto dto);\n}\n',
    'app/core/BaseService.java': 'package app.core;\npublic abstract class BaseService {\n  protected void audit(long id) {\n  }\n}\n',
    'app/core/Limits.java': 'package app.core;\npublic class Limits {\n  public static final int MAX = 5;\n}\n',
    'app/web/Video.java': 'package app.web;\npublic class Video {\n  public Video(int a) {\n  }\n  public Video(int a, String b) {\n  }\n}\n',
    'app/other/UserService.java': 'package app.other;\nclass UserService {\n  public User findById(long id) {\n  }\n}\n',
  })
  const at = async (line: number, name: string) => {
    const text = (await io.read('/r/app/web/VideoResource.java')).split('\n')[line - 1] ?? ''
    const r = await resolveDefinition(io, '/r', 'app/web/VideoResource.java', line, text, name, text.indexOf(name) + 1)
    return r ? `${r.found[0]?.path.replace('/r/', '')}:${r.found[0]?.line} ${r.via} ${r.found.length}` : 'none'
  }
  // The field's type decides, not the first file that happens to declare a findById.
  expect(await at(7, 'findById')).toBe('app/core/VideoService.java:3 type 1')
  expect(await at(8, 'findById')).toBe('app/core/VideoService.java:5 type 1')
  expect(await at(9, 'audit')).toBe('app/core/BaseService.java:3 type 1')
  expect(await at(10, 'MAX')).toBe('app/core/Limits.java:3 import 1')
  // A type opens its class, also after `new`.
  expect(await at(11, 'Video')).toBe('app/web/Video.java:2 import 1')
  expect(await at(5, 'VideoService')).toBe('app/core/VideoService.java:2 import 1')
  // Same number of arguments: the argument's declared type picks the overload.
  expect(await at(13, 'toEntity')).toBe('app/core/VideoService.java:8 type 1')
})

test('definition lookup: imports through path aliases and barrels, destructuring, and a choice when unsure (TS)', async () => {
  const io = memRepo({
    'tsconfig.json': '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } }, // comment\n "include": ["**/*.ts", ".next/types/**/*.ts"] }',
    'src/page.tsx': [
      "import { formatDate } from '@/lib/date'",
      "import Button from '@/ui/button'",
      "import { useThing } from '@/hooks'",
      "import { ROUTES } from '@/lib/routes'",
      'export function Page({',
      '  title,',
      '}: Props) {',
      '  const [open, setOpen] = useState(false)',
      '  setOpen(formatDate(title))',
      '  useThing()',
      '  return <Button />',
      '  save()',
      '  const {',
      '    source: { duration },',
      '  } = video',
      '  go(ROUTES.videos.channel(duration))',
      '}',
    ].join('\n'),
    'src/lib/date.ts': '// dates\nexport function formatDate(ms: number) {\n}\n',
    'src/lib/routes.ts': 'export const ROUTES = {\n  videos: {\n    channel: (id: string) => `/${id}`,\n  },\n}\n',
    'src/ui/button.tsx': 'function Button() {\n}\nexport default Button\n',
    'src/hooks/index.ts': "export { useThing } from './use-thing'\n",
    'src/hooks/use-thing.ts': 'export const useThing = () => {\n}\n',
    'src/a/save.ts': 'export function save() {\n}\n',
    'src/b/save.ts': 'export function save() {\n}\n',
  })
  const at = async (line: number, name: string) => {
    const text = (await io.read('/r/src/page.tsx')).split('\n')[line - 1] ?? ''
    const r = await resolveDefinition(io, '/r', 'src/page.tsx', line, text, name, text.indexOf(name) + 1)
    return r ? `${r.found[0]?.path.replace('/r/', '')}:${r.found[0]?.line} ${r.via} ${r.found.length}` : 'none'
  }
  expect(await at(9, 'formatDate')).toBe('src/lib/date.ts:2 import 1')
  expect(await at(11, 'Button')).toBe('src/ui/button.tsx:1 import 1')
  expect(await at(10, 'useThing')).toBe('src/hooks/use-thing.ts:1 import 1')
  expect(await at(9, 'setOpen')).toBe('src/page.tsx:8 same file 1')
  expect(await at(9, 'title')).toBe('src/page.tsx:6 same file 1')
  // Two equally likely declarations: both are offered rather than guessing.
  expect(await at(12, 'save')).toBe('src/a/save.ts:1 text search 2')
  expect(await at(16, 'duration')).toBe('src/page.tsx:14 same file 1')
  expect(await at(16, 'channel')).toBe('src/lib/routes.ts:3 import 1')
})

test('an ambiguous name offers its candidates; Show usages lists the uses that reach the declaration', async ($, on) => {
  const A = 'import x from "y"\nexport const res = save(1)\n'
  const SAVE_A = 'export function save(n: number) {\n}\n'
  let lsp = false
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: /src\/(one|two)\/save\.ts|src\/a\.ts/.test(seen(e)) }))
  on('fs.read', (_, e) => ({ value: /save\.ts/.test(seen(e)) ? SAVE_A : /b\.ts/.test(seen(e)) ? "import { res } from './a'\nuse(res)\n" : A }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
    if (args.startsWith('status')) return ok(' M src/a.ts\0')
    if (args.includes('-- src/a.ts')) return ok('diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n import x from "y"\n-const r = 1\n+export const res = save(1)\n')
    if (args === 'ls-files') return ok('src/a.ts\nsrc/one/save.ts\nsrc/two/save.ts\n')
    if (args.startsWith('grep') && args.includes('-e res '))
      return ok('src/a.ts:2:export const res = save(1)\nsrc/b.ts:2:use(res)\nsrc/c.ts:1:const res = 2\n')
    if (args.startsWith('grep') && args.includes('save'))
      return ok('src/a.ts:2:const r = save(1)\nsrc/one/save.ts:1:export function save(n: number) {\nsrc/two/save.ts:1:export function save(n: number) {\n')
    return ok('', 1)
  })
  on('tool.call', (_, e) =>
    e.tool === 'LSP' && lsp && (e as { operation?: string }).operation === 'findReferences'
      ? { result: { operation: 'findReferences', result: 'Found 2 references:\n  src/a.ts:2:11\n  src/one/save.ts:1:17', filePath: 'src/a.ts' } }
      : { result: {}, isError: true },
  )
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  // The terminal keeps the whole-line Go to; word clicks are covered on the desktop below.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // Two files declare save: the chip says so, and pressing it lists both instead of guessing.
  await ui.press({ key: 'p:new:2' })
  expect((await ui.find({ key: 'def:save' }))?.text).toBe('save (2)')
  await ui.press({ key: 'def:save' })
  expect(await ui.find({ type: 'Text', text: '2 places declare save; pick one' })).toBeDefined()
  expect((await ui.find({ key: 'ch:1' }))?.text).toBe('save.ts:1  export function save(n: number) {  src/two')
  await ui.press({ key: 'ch:1' })
  expect(await ui.find({ type: 'Text', text: 'no changes' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^to a\.ts · found by your choice$/ })).toBeDefined()
  await ui.press({ key: 'back-here' })

  // `res` is declared on this line, so it offers its usages and no Go to; `save` is used here, so it offers Go to and no usages.
  await ui.press({ key: 'p:new:2' })
  expect(await ui.find({ key: 'def:res' })).toBeUndefined()
  expect(await ui.find({ key: 'use:save' })).toBeUndefined()
  // Without a language server, only uses that reach this declaration count: b.ts imports it, c.ts has its own res.
  // Its one usage (b.ts imports it; c.ts has its own res) opens directly, as IntelliJ does.
  await ui.press({ key: 'use:res' })
  expect(await ui.find({ type: 'Text', text: /^to a\.ts · found by its only usage$/ })).toBeDefined()
  await ui.press({ key: 'back-here' })
  await ui.press({ key: 'p:new:2' })

  await ui.unmount()
})

test('highlighting: keywords, strings, comments, numbers, types and annotations, line by line', () => {
  const kinds = (line: string, inComment = false) => tokenize(line, inComment).tokens.filter(t => t.kind !== 'plain').map(t => `${t.kind}:${t.text}`)
  expect(kinds('  @Override public Video find(long id) { return "x"; } // done')).toEqual(['annotation:@Override', 'keyword:public', 'type:Video', 'functionDeclaration:find', 'keyword:long', 'keyword:return', 'string:"x"', 'comment:// done'])
  // A call, a constant and a member access, as an IDE colours them apart.
  expect(kinds('    videoEntity.setPublished(MAX_SIZE, this.count);')).toEqual(['function:setPublished', 'constant:MAX_SIZE', 'keyword:this', 'property:count'])
  expect(kinds('const n = 42 /* a')).toEqual(['keyword:const', 'number:42', 'comment:/* a'])
  expect(tokenize('const n = 42 /* a').inComment).toBe(true)
  expect(kinds('still comment */ x', true)).toEqual(['comment:still comment */'])
  expect(kinds("const s = 'it\\'s'")).toEqual(['keyword:const', "string:'it\\'s'"])
  expect(kinds('id2 + 3')).toEqual(['number:3'])
})

test('usages: only what reaches the definition, tests counted apart', async () => {
  const io = memRepo({
    'app/core/VideoDao.java': 'package app.core;\npublic class VideoDao extends BaseDao {\n  private record Row(long id) {\n  }\n  public Video findById(long id) {\n  }\n}\n',
    'app/core/UserDao.java': 'package app.core;\npublic class UserDao {\n  public User findById(long id) {\n  }\n}\n',
    'app/core/Ids.java': 'package app.core;\npublic class Ids {\n  public static long parse(String s) {\n  }\n}\n',
    'app/web/A.java': 'import app.core.VideoDao;\nimport static app.core.Ids.parse;\nclass A {\n  VideoDao videoDao;\n  UserDao userDao;\n  void a() {\n    videoDao.findById(parse("x"));\n    userDao.findById(1);\n    // videoDao.findById(2) in a comment\n  }\n}\n',
    'app/web/ATest.java': 'class ATest {\n  VideoDao videoDao;\n  void t() {\n    videoDao.findById(3);\n  }\n}\n',
    'src/lib/date.ts': 'export function formatDate(n: number) {\n}\nexport const ROUTES = {\n  channel: (id: string) => id,\n}\n',
    'src/a.tsx': "import { formatDate, ROUTES } from './lib/date'\nformatDate(1)\nROUTES.channel('x')\n",
    'src/b.tsx': 'function formatDate() {\n}\nformatDate()\nconst [open, setOpen] = useState(false)\nsetOpen(true)\n',
    'src/c.tsx': 'setOpen(false)\n',
  })
  const at = (path: string, line: number) => ({ path: `/r/${path}`, line, text: '' })
  const show = async (name: string, path: string, line: number) => {
    const u = await findUsages(io, '/r', name, at(path, line))
    return `${u.items.map(i => `${i.path.replace('/r/', '')}:${i.line}`).join(' ')} | tests ${u.hiddenTests}`
  }
  // The nested record above does not make it the owner of findById.
  expect(enclosingType((await io.read('/r/app/core/VideoDao.java')), 5)).toBe('VideoDao')
  expect(await show('findById', 'app/core/VideoDao.java', 5)).toBe('app/web/A.java:7 | tests 1')
  expect(await show('parse', 'app/core/Ids.java', 3)).toBe('app/web/A.java:7 | tests 0')
  expect(await show('formatDate', 'src/lib/date.ts', 1)).toBe('src/a.tsx:2 | tests 0')
  expect(await show('channel', 'src/lib/date.ts', 4)).toBe('src/a.tsx:3 | tests 0')
  expect(await show('setOpen', 'src/b.tsx', 4)).toBe('src/b.tsx:5 | tests 0')
})

test("TypeScript files are answered by the repo's own compiler: chips, types, usages and colours", async ($, on) => {
  const A = "import { load } from './lib'\nexport const item = load(id)\n"
  const asked: string[] = []
  let changed = '+export const item = load(id)'
  let onlyOne = false
  mock.clock(on)
  on('tool.call', () => ({ result: {} }))
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: /node_modules\/typescript\/package\.json|src\/(lib|types|b)\.ts/.test(seen(e)) }))
  on('fs.read', () => ({ value: A }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plug' } }))
  on('process.spawn', async function* (_$, _e, _next) {
    yield { stream: 'stdout', text: `READY ${TOKEN}\n` }
    return { value: { code: 0, signal: null } }
  })
  const P = (file: string, line: number, col: number, text: string, isDefinition = false) => ({ path: `${ROOT}/${file}`, line, col, text, isDefinition, inLib: false })
  on('http.fetch', (_, e) => {
    const q = JSON.parse(String((e as { init?: { body?: string } }).init?.body ?? (e as { body?: string }).body ?? '{}')) as { op: string; cols?: number[] }
    asked.push(q.op)
    const byCol: Record<number, unknown[]> = { 14: [P('src/a.ts', 2, 14, 'export const item = load(id)', true)], 21: [P('src/lib.ts', 1, 17, 'export function load(id: Id) {', true)], 26: [P('src/a.ts', 3, 7, 'const id: Id = 1', true)] }
    const types: Record<number, unknown[]> = { 26: [P('src/types.ts', 4, 18, 'export interface Id {')] }
    const body =
      q.op === 'classify' ? { lines: { '2': [[1, 6, 'keyword'], [8, 5, 'keyword'], [14, 4, 'variable'], [21, 4, 'function'], [26, 2, 'variable']] } }
      : q.op === 'def' ? { results: (q.cols ?? []).map(c => byCol[c] ?? []) }
      : q.op === 'type' ? { results: (q.cols ?? []).map(c => types[c] ?? []) }
      : onlyOne
        ? { results: [[P('src/b.ts', 2, 3, 'use(item)'), P('src/b.test.ts', 2, 3, 'use(item)')]] }
        : { results: [[P('src/a.ts', 2, 14, 'export const item = load(id)', true), P('src/b.ts', 4, 3, 'use(item)'), P('src/b.ts', 9, 3, 'show(item)')]] }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M src/a.ts\0')
    if (args.includes('-- src/a.ts')) return ok(`diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n import { load } from './lib'\n-export const item = 1\n${changed}\n`)
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  // The terminal keeps the whole-line Go to; word clicks are covered on the desktop below.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  // The compiler's colour classes paint the line: the call in the function colour.
  for (let i = 0; i < 5 && !asked.includes('classify'); i++) await ui.find({ key: 'files' })
  expect((await ui.findAll({ type: 'Text' })).some(t => t.text === 'load' && t.props.color === 'warning')).toBe(true)

  // `item` is declared here (its definition is itself): usages. `load` and `id` are used: Go to, and `id` its type too.
  await ui.press({ key: 'p:new:2' })
  expect(await ui.find({ key: 'use:item' })).toBeDefined()
  expect(await ui.find({ key: 'def:item' })).toBeUndefined()
  expect(await ui.find({ key: 'def:load' })).toBeDefined()
  expect((await ui.find({ key: 'type:id' }))?.text).toBe('id: Id')
  await ui.press({ key: 'def:load' })
  expect(await ui.find({ type: 'Text', text: /^to a\.ts · found by TypeScript$/ })).toBeDefined()
  await ui.press({ key: 'back-here' })

  // A clicked word opens the menu of that name alone; keywords are no buttons.
  expect(await ui.find({ key: 'w:new:2:1' })).toBeUndefined()
  await ui.press({ key: 'w:new:2:26' })
  expect((await ui.find({ key: 'def:id' }))?.text).toBe('Go to definition')
  expect((await ui.find({ key: 'type:id' }))?.text).toBe('Go to type Id')
  expect(await ui.find({ key: 'def:load' })).toBeUndefined()
  await ui.press({ key: 'w:new:2:14' })
  expect((await ui.find({ key: 'use:item' }))?.text).toBe('Show usages')
  expect(await ui.find({ key: 'def:id' })).toBeUndefined()
  // The same word again closes it.
  await ui.press({ key: 'w:new:2:14' })
  expect(await ui.find({ key: 'use:item' })).toBeUndefined()

  // Usages are the compiler's references, the declaration itself left out.
  await ui.press({ key: 'p:new:2' })
  await ui.press({ key: 'use:item' })
  expect(await ui.find({ type: 'Text', text: '2 usages of item' })).toBeDefined()
  expect((await ui.find({ key: 'ch:1' }))?.text).toBe('b.ts:9  show(item)  src')

  // Claude edits the file: its colours are asked for again, not the old version's laid on the new text.
  const before = asked.filter(op => op === 'classify').length
  changed = '+export const item = load(id) // cached'
  await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/src/a.ts`, old_string: 'load(id)', new_string: 'load(id) // cached' })
  for (let i = 0; i < 5 && asked.filter(op => op === 'classify').length === before; i++) await ui.find({ key: 'files' })
  expect(asked.filter(op => op === 'classify').length).toBeGreaterThan(before)
  await ui.unmount()

  // On the desktop the words are the only way in: no line-wide Go to, a word opens its own menu.
  const desk = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await desk.find({ key: 'p:new:2' })).toBeUndefined()
  await desk.press({ key: 'w:new:2:26' })
  expect((await desk.find({ key: 'def:id' }))?.text).toBe('Go to definition')
  // One usage besides tests opens directly, saying how many tests use it.
  onlyOne = true
  await desk.press({ key: 'w:new:2:14' })
  await desk.press({ key: 'use:item' })
  expect(await desk.find({ type: 'Text', text: /found by its only usage \(1 more in tests\)$/ })).toBeDefined()
  await desk.unmount()
})

test('Java: the review starts jdtls for its checkout at once; the rules answer while it indexes', async ($, on) => {
  const J = 'class A {\n    Video v = dao.find(id);\n}\n'
  const spawned: string[][] = []
  let isIndexed = false
  mock.clock(on)
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  const LOMBOK = '/home/me/.m2/repository/org/projectlombok/lombok'
  const entry = (name: string, kind: 'dir' | 'file') => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })
  on('fs.list', (_, e) => ({ value: seen(e).includes(LOMBOK) ? [entry('1.18.8', 'dir'), entry('1.18.48', 'dir'), entry('maven-metadata-local.xml', 'file')] : [] }))
  on('fs.exists', (_, e) => ({ value: /lombok-1\.18\.(8|48)\.jar/.test(seen(e)) }))
  on('fs.read', () => ({ value: J }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plug', CLAUDE_PLUGIN_DATA: '/home/me/.claude/plugins/data/change-review' } }))
  on('process.spawn', async function* (_$, e, _next) {
    spawned.push([...e.argv])
    yield { stream: 'stdout', text: `READY ${TOKEN}\n` }
    // A helper keeps running for the session.
    await new Promise(() => undefined)
    return { value: { code: 0, signal: null } }
  })
  let sharedElsewhere = false
  on('http.fetch', (_, e) => {
    const isPing = String((e as { init?: { body?: string } }).init?.body ?? (e as { body?: string }).body ?? '').includes('"ping"')
    if (isPing) return { value: { status: sharedElsewhere ? 200 : 503, ok: sharedElsewhere, headers: {}, text: '{"ok":true}' } }
    const P = { path: `${ROOT}/src/Dao.java`, line: 2, col: 10, text: 'Video find(long id) {', isDefinition: true, inLib: false }
    const body = isIndexed ? { results: [[P]] } : { indexing: true }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } }
  })
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'printenv HOME') return ok('/home/me\n')
    if (args.startsWith('sh -c command -v')) return ok(e.argv.at(-1) === 'jdtls' ? '/opt/homebrew/bin/jdtls\n' : '/usr/local/bin/node\n')
    if (args.includes('rev-parse --show-toplevel') && sharedElsewhere) return ok(`${ROOT}2\n`)
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M src/A.java\0')
    if (args.includes('-- src/A.java')) return ok('diff --git a/src/A.java b/src/A.java\n@@ -1,3 +1,3 @@\n class A {\n-    Video v = null;\n+    Video v = dao.find(id);\n }\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })

  // Opening the review starts jdtls for this checkout alone, with Lombok and its own index folder, before any click.
  for (let i = 0; i < 5 && !spawned.length; i++) await ui.find({ key: 'files' })
  expect(spawned).toHaveLength(1)
  // Node by its full path (Windows starts nothing by bare name without a shell).
  expect(spawned[0]).toEqual([
    '/usr/local/bin/node', '/plug/hooks/jdtnav.cjs', expect.stringMatching(/^\/tmp\/change-review-java-[0-9a-f]{8}\.sock$/), ROOT, '/opt/homebrew/bin/jdtls',
    // The newest Lombok by version, not by text (1.18.48 over 1.18.8); the index folder, in the plugin's data folder, is named for this checkout alone.
    `${LOMBOK}/1.18.48/lombok-1.18.48.jar`, expect.stringMatching(/^\/home\/me\/\.claude\/plugins\/data\/change-review\/jdtls\/app-[0-9a-f]{8}$/),
  ])

  // While it indexes, the rules answer (here: nothing found for `find`).
  await ui.press({ key: 'w:new:2:19' })
  expect(await ui.find({ type: 'Text', text: 'Nothing to go to for find' })).toBeDefined()

  // Indexed, the same click gets jdtls's answer.
  isIndexed = true
  await ui.press({ key: 'w:new:2:19' })
  await ui.press({ key: 'w:new:2:19' })
  expect((await ui.find({ key: 'def:find' }))?.text).toBe('Go to definition')
  await ui.press({ key: 'def:find' })
  expect(await ui.find({ type: 'Text', text: /^to A\.java · found by Java index$/ })).toBeDefined()
  expect(spawned).toHaveLength(1)
  await ui.unmount()
})

test('Java: a checkout another session already indexes is shared, not started again', async ($, on) => {
  const spawned: string[] = []
  const asked: string[] = []
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  // Another session's helper for this checkout left its address beside the index folder.
  on('fs.read', (_, e) => ({ value: seen(e).includes('.endpoint.json') ? JSON.stringify({ socket: '/tmp/change-review-java-shared.sock', token: TOKEN, pid: 1 }) : 'class A {\n    Video v = dao.find(id);\n}\n' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plug' } }))
  on('process.spawn', async function* (_$, e, _next) {
    spawned.push(e.argv.join(' '))
    yield { stream: 'stdout', text: `READY ${TOKEN}\n` }
    await new Promise(() => undefined)
    return { value: { code: 0, signal: null } }
  })
  on('http.fetch', (_, e) => {
    const body = String((e as { init?: { body?: string } }).init?.body ?? (e as { body?: string }).body ?? '')
    asked.push(body)
    return { value: { status: 200, ok: true, headers: {}, text: body.includes('"ping"') ? '{"ok":true}' : '{"indexing":true}' } }
  })
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'printenv HOME') return ok('/home/me\n')
    if (args.startsWith('sh -c command -v')) return ok(e.argv.at(-1) === 'jdtls' ? '/opt/homebrew/bin/jdtls\n' : '/usr/local/bin/node\n')
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M src/A.java\0')
    if (args.includes('-- src/A.java')) return ok('diff --git a/src/A.java b/src/A.java\n@@ -1,3 +1,3 @@\n class A {\n-    Video v = null;\n+    Video v = dao.find(id);\n }\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'w:new:2:19' })
  expect(asked.some(b => b.includes('"ping"'))).toBe(true)
  expect(asked.some(b => b.includes('"def"'))).toBe(true)
  expect(spawned).toEqual([])
  await ui.unmount()
})

test('infra: Terraform references go to their declarations, and declarations list their uses', async () => {
  const io = memRepo({
    'infra/variables.tf': 'variable "region" {\n  type = string\n}\n',
    'infra/main.tf':
      'locals {\n  tags = { team = "vm" }\n  name = "x"\n}\nresource "azurerm_resource_group" "main" {\n  location = var.region\n  tags     = local.tags\n}\nmodule "db" {\n  source = "../modules/db"\n  rg     = azurerm_resource_group.main.name\n}\noutput "db" {\n  value = module.db.id\n}\n',
    'modules/db/main.tf': 'resource "x" "y" {}\n',
    'other/main.tf': 'variable "region" {}\nlocals {\n  tags = 1\n}\n',
  })
  const def = async (line: number, text: string, word: string) =>
    (await resolveInfra(io, '/r', 'infra/main.tf', text, text.lastIndexOf(word) + 1))?.found.map(f => `${f.path.slice(3)}:${f.line}`)
  // Each reference resolves in its own module folder, never in another one with the same names.
  expect(await def(6, '  location = var.region', 'region')).toEqual(['infra/variables.tf:1'])
  expect(await def(7, '  tags     = local.tags', 'tags')).toEqual(['infra/main.tf:2'])
  expect(await def(11, '  rg     = azurerm_resource_group.main.name', 'main')).toEqual(['infra/main.tf:5'])
  expect(await def(14, '  value = module.db.id', 'db')).toEqual(['infra/main.tf:9'])
  expect(await def(10, '  source = "../modules/db"', 'db')).toEqual(['modules/db/main.tf:1'])
  // A plain word, or a local that is not declared, goes nowhere rather than to a lookalike.
  expect(await def(7, '  tags     = local.missing', 'missing')).toBeUndefined()
  expect(await def(2, '  type = string', 'string')).toBeUndefined()
  // The variable's uses; a `name =` that is not inside locals declares nothing.
  expect((await infraUsages(io, '/r', 'infra/variables.tf', 1))?.map(u => `${u.path.slice(3)}:${u.line}`)).toEqual(['infra/main.tf:6'])
  expect((await infraUsages(io, '/r', 'infra/main.tf', 2))?.map(u => u.line)).toEqual([7])
  expect(await infraUsages(io, '/r', 'infra/main.tf', 6)).toBeNull()
  // The declared name is the quoted one, so only it offers usages.
  expect(await infraDeclaredSpan(io, '/r', 'infra/variables.tf', 1, 'variable "region" {')).toEqual([11, 16])
})

test('infra: Helm values paths open in every values file; include goes to its define', async () => {
  const io = memRepo({
    'helm/app/Chart.yaml': 'name: app\n',
    'helm/app/values.yaml': 'image:\n  repository: x\n  tag: "1"\nresources:\n  limits:\n    tag: 2\nimage-pull-secrets: []\n',
    'helm/app/values/prod.yaml': 'image:\n  tag: "2"\n',
    'helm/app/templates/_helpers.tpl': '{{- define "app.labels" -}}\nteam: vm\n{{- end }}\n',
    'helm/app/templates/deployment.yaml': 'image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"\nlabels: {{- include "app.labels" . | nindent 4 }}\nsecrets: {{ .Values.image-pull-secrets }}\n',
  })
  const def = async (text: string, at: string) => (await resolveInfra(io, '/r', 'helm/app/templates/deployment.yaml', text, text.indexOf(at) + 1))?.found.map(f => `${f.path.slice(3)}:${f.line}`)
  const line = 'image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"'
  // The full path decides, not the last key: `tag` under image, never resources.limits.tag; values.yaml first, then each environment.
  expect(await def(line, 'tag }}')).toEqual(['helm/app/values.yaml:3', 'helm/app/values/prod.yaml:2'])
  expect(await def(line, 'image.repository')).toEqual(['helm/app/values.yaml:1', 'helm/app/values/prod.yaml:1'])
  expect(await def('labels: {{- include "app.labels" . | nindent 4 }}', 'labels"')).toEqual(['helm/app/templates/_helpers.tpl:1'])
  // A hyphenated key is one name.
  expect(await def('secrets: {{ .Values.image-pull-secrets }}', 'pull')).toEqual(['helm/app/values.yaml:7'])
  // From the values file, the key lists the templates using that exact path.
  expect((await infraUsages(io, '/r', 'helm/app/values.yaml', 3))?.map(u => `${u.path.slice(3)}:${u.line}`)).toEqual(['helm/app/templates/deployment.yaml:1'])
  expect(await infraUsages(io, '/r', 'helm/app/values.yaml', 6)).toEqual([])
  expect(yamlPath('a:\n  b:\n    - name: x\n      c: 1\n'.split('\n'), 3)).toEqual(['a', 'b', 'c'])
  expect(yamlFind('a:\n  b: 1\nb: 2\n', ['b'])).toBe(3)
})

test('infra: workflow inputs, needs, steps and local actions', async () => {
  const wf = 'on:\n  workflow_dispatch:\n    inputs:\n      skip:\n        type: boolean\njobs:\n  build:\n    steps:\n      - id: ver\n        run: echo\n      - uses: ./.github/actions/setup\n      - run: mvn -Dskip=${{ inputs.skip }} -Dv=${{ steps.ver.outputs.v }}\n  deploy:\n    needs: [build]\n    if: needs.build.result\n'
  const io = memRepo({ '.github/workflows/ci.yml': wf, '.github/actions/setup/action.yml': 'name: setup\n' })
  const def = async (text: string, at: string) => (await resolveInfra(io, '/r', '.github/workflows/ci.yml', text, text.indexOf(at) + 1))?.found.map(f => `${f.path.slice(3)}:${f.line}`)
  const run = '      - run: mvn -Dskip=${{ inputs.skip }} -Dv=${{ steps.ver.outputs.v }}'
  expect(await def(run, 'skip }}')).toEqual(['.github/workflows/ci.yml:4'])
  expect(await def(run, 'ver.')).toEqual(['.github/workflows/ci.yml:9'])
  expect(await def('    needs: [build]', 'build')).toEqual(['.github/workflows/ci.yml:7'])
  expect(await def('    if: needs.build.result', 'build')).toEqual(['.github/workflows/ci.yml:7'])
  expect(await def('      - uses: ./.github/actions/setup', 'setup')).toEqual(['.github/actions/setup/action.yml:1'])
  expect((await infraUsages(io, '/r', '.github/workflows/ci.yml', 4))?.map(u => u.line)).toEqual([12])
  expect((await infraUsages(io, '/r', '.github/workflows/ci.yml', 7))?.map(u => u.line)).toEqual([14, 15])
})

test('infra colours: keys, block words, comments, and templates inside strings', () => {
  const kinds = (line: string, kind: 'tf' | 'helm' | 'workflow') => tokenizeInfra(line, kind).filter(t => t.kind !== 'plain').map(t => `${t.kind}:${t.text.trim()}`)
  for (const [line, kind] of [
    ['  image: "{{ .Values.image.tag }}"  # pinned', 'helm'],
    ['  tags = merge(local.tags, { env = "${var.env}-x" })', 'tf'],
    ['        run: mvn -Dskip=${{ inputs.skip }}', 'workflow'],
  ] as const) expect(tokenizeInfra(line, kind).map(t => t.text).join('')).toBe(line)
  expect(kinds('  image: "{{ .Values.image.tag }}"  # pinned', 'helm')).toEqual(['property:image', 'string:"', 'keyword:{{', 'type:Values', 'property:image', 'property:tag', 'keyword:}}', 'string:"', 'comment:# pinned'])
  expect(kinds('resource "azurerm_storage_account" "media" {', 'tf')).toEqual(['keyword:resource', 'string:"azurerm_storage_account"', 'string:"media"'])
  expect(kinds('  name     = var.storage_name # main', 'tf')).toEqual(['property:name', 'keyword:var', 'property:storage_name', 'comment:# main'])
  // A `#` inside a value is not a comment.
  expect(kinds('  url: http://x/#anchor', 'helm')).toEqual(['property:url'])
})

test('infra in the pane: names in strings are clickable; a declaration offers usages, a reference Go to', async ($, on) => {
  const files: Record<string, string> = {
    'infra/variables.tf': 'variable "deploy-region" {\n  type = string\n}\n',
    'infra/main.tf': 'resource "azurerm_resource_group" "main" {\n  location = var.deploy-region\n}\n',
  }
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: Object.keys(files).some(f => seen(e).includes(f)) }))
  on('fs.read', (_, e) => ({ value: Object.entries(files).find(([f]) => seen(e).includes(f))?.[1] ?? '' }))
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M infra/main.tf\0 M infra/variables.tf\0')
    if (args.endsWith('ls-files')) return ok(`${Object.keys(files).join('\n')}\n`)
    if (args.includes('-- infra/main.tf')) return ok('diff --git a/infra/main.tf b/infra/main.tf\n@@ -1,3 +1,3 @@\n resource "azurerm_resource_group" "main" {\n-  location = "westeurope"\n+  location = var.deploy-region\n }\n')
    if (args.includes('-- infra/variables.tf')) return ok('diff --git a/infra/variables.tf b/infra/variables.tf\n@@ -1,3 +1,3 @@\n-variable "location" {\n+variable "deploy-region" {\n   type = string\n }\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'file:' + ROOT + '::infra/main.tf' })
  // `region` after var. goes to its declaration.
  expect((await ui.find({ key: 'w:new:2:18' }))?.text).toBe('deploy-region')
  await ui.press({ key: 'w:new:2:18' })
  expect((await ui.find({ key: 'def:deploy-region' }))?.text).toBe('Go to definition')
  await ui.press({ key: 'def:deploy-region' })
  expect(await ui.find({ type: 'Text', text: /^to main\.tf · found by Terraform$/ })).toBeDefined()
  // There, the quoted name is clickable and offers its usages; its one use opens directly.
  expect(await ui.find({ key: 'w:new:1:11' })).toBeDefined()
  await ui.press({ key: 'w:new:1:11' })
  expect((await ui.find({ key: 'use:deploy-region' }))?.text).toBe('Show usages')
  expect(await ui.find({ key: 'def:deploy-region' })).toBeUndefined()
  await ui.unmount()
})

test('setup: first use opens it with the repos’ stacks ticked; install asks Claude for the missing tools; it stays closed once done', async ($, on) => {
  const store: Record<string, unknown> = {}
  const asked: string[] = []
  let hasJdtls = false
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', () => ({ value: 'class A {}\n' }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => ((store[e.key] = e.value), { value: undefined }))
  on('prompt.submit', (_, e) => (asked.push(e.text), { text: e.text }))
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args.startsWith('sh -c command -v')) return e.argv.at(-1) === 'node' ? ok('/usr/local/bin/node\n') : hasJdtls ? ok('/opt/homebrew/bin/jdtls\n') : ok('', 1)
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M src/A.java\0')
    if (args.endsWith('ls-files')) return ok('pom.xml\nsrc/A.java\nui/package.json\n.github/workflows/ci.yml\n')
    if (args.includes('-- src/A.java')) return ok('diff --git a/src/A.java b/src/A.java\n@@ -1 +1 @@\n-class B {}\n+class A {}\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (let i = 0; i < 40 && !(await ui.find({ key: 'su:done' })); i++) await ui.find({ key: 'files' })

  // Ticked from the repo: Java, TypeScript, GitHub Actions; each says what it needs here.
  expect((await ui.find({ key: 'su:t:java' }))?.text).toBe('☑ Java / Spring  needs jdtls')
  expect((await ui.find({ key: 'su:t:ts' }))?.text).toBe('☑ TypeScript / React  node ✓ installed')
  expect((await ui.find({ key: 'su:t:actions' }))?.text).toBe('☑ GitHub Actions  built in')
  expect((await ui.find({ key: 'su:t:go' }))?.text).toBe('☐ Go  built in')
  // Unticking Java leaves nothing to install; ticking it again brings the button back.
  await ui.press({ key: 'su:t:java' })
  expect(await ui.find({ key: 'su:install' })).toBeUndefined()
  await ui.press({ key: 'su:t:java' })
  expect((await ui.find({ key: 'su:install' }))?.text).toBe('Install jdtls')
  await ui.press({ key: 'su:install' })
  expect(asked).toHaveLength(1)
  expect(asked[0]).toContain('brew install jdtls')
  expect(asked[0]).not.toContain('Node.js')
  const saved = store.setup as { done: boolean; stacks: string[]; dismissed: string[] }
  expect({ ...saved, stacks: [...saved.stacks].sort() }).toEqual({ done: true, stacks: ['actions', 'java', 'ts'], dismissed: [] })
  expect(await ui.find({ key: 'su:done' })).toBeUndefined()

  // The next listing does not open it again, but the Java file still hints at jdtls until dismissed.
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  for (let i = 0; i < 5 && !(await ui.find({ key: 'nudge:go:jdtls' })); i++) await ui.find({ key: 'files' })
  expect(await ui.find({ key: 'su:done' })).toBeUndefined()
  expect(await ui.find({ key: 'nudge:go:jdtls' })).toBeDefined()
  await ui.press({ key: 'nudge:x:jdtls' })
  expect(await ui.find({ key: 'nudge:go:jdtls' })).toBeUndefined()
  expect((store.setup as { dismissed: string[] }).dismissed).toEqual(['jdtls'])

  // /changes setup opens it again with the saved choices.
  hasJdtls = true
  await $.command.run({ command: 'changes', args: 'setup' } as CommandRunInput)
  expect(await ui.find({ key: 'su:done' })).toBeDefined()
  // Reopening checks the tools again: jdtls, installed meanwhile, now shows as installed.
  expect((await ui.find({ key: 'su:t:java' }))?.text).toBe('☑ Java / Spring  jdtls ✓ installed')
  expect((await ui.find({ key: 'su:t:go' }))?.text).toBe('☐ Go  built in')
  await ui.unmount()
})

test('host helpers: one spelling per path, LF text, and where helpers listen', () => {
  expect(toSlash('C:\\Users\\me\\repo\\')).toBe('C:/Users/me/repo')
  expect(toSlash('c:/dev/app')).toBe('C:/dev/app')
  expect(toSlash('C:/')).toBe('C:/')
  expect(toSlash('/r/app/')).toBe('/r/app')
  expect(toSlash('/')).toBe('/')
  expect(lf('a\r\nb\rc\n')).toBe('a\nb\nc\n')
  expect(looksWindows('C:\\x')).toBe(true)
  expect(looksWindows('\\\\server\\share')).toBe(true)
  expect(looksWindows('/home/me')).toBe(false)
  const win = { isWindows: true, root: '', data: '', home: '' }
  const unix = { ...win, isWindows: false }
  // Windows: a port on 127.0.0.1, as the engine's fetch reaches no named pipe.
  expect(socketPath(win, 'java', 'abcd1234', true)).toBe('tcp')
  expect(socketPath(unix, 'java', 'abcd1234', true)).toBe('/tmp/change-review-java-abcd1234.sock')
  // A session's own helper gets a name no other session shares.
  expect(socketPath(unix, 'ts', 'abcd1234', false)).toMatch(/^\/tmp\/change-review-ts-abcd1234-[0-9a-z]+\.sock$/)
  expect(socketPath(unix, 'ts', 'abcd1234', false)).not.toBe(socketPath(unix, 'ts', 'abcd1234', false))
  // The address a helper prints: token, and its port on 127.0.0.1.
  expect(readyEndpoint(`READY ${TOKEN} 51234\r\n`, 'tcp')).toEqual({ port: 51234, token: TOKEN })
  expect(readyEndpoint(`READY ${TOKEN}\n`, '/tmp/x.sock')).toEqual({ socketPath: '/tmp/x.sock', token: TOKEN })
  // A bare READY (an older helper) gives no address.
  expect(readyEndpoint('READY\n', '/tmp/x.sock')).toBeNull()
})

test('Windows: node and jdtls come from `where`, home from %USERPROFILE%, the helper listens on a named pipe, CRLF diffs read clean', async ($, on) => {
  const WIN = 'C:/r/app'
  const spawned: string[][] = []
  mock.clock(on)
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: 'C:\\r\\app' }))
  const LOMBOK = 'C:/Users/me/.m2/repository/org/projectlombok/lombok'
  on('fs.list', (_, e) => ({ value: seen(e).includes('/Users/me/.m2/repository/org/projectlombok/lombok') ? [{ name: '1.18.30', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] : [] }))
  on('fs.exists', (_, e) => ({ value: seen(e).includes('lombok-1.18.30.jar') }))
  on('fs.read', () => ({ value: 'class A {\r\n    Video v = dao.find(id);\r\n}\r\n' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:\\Users\\me\\.claude\\plugins\\cache\\change-review', CLAUDE_PLUGIN_DATA: 'C:\\Users\\me\\.claude\\plugins\\data\\change-review' } }))
  on('process.spawn', async function* (_$, e, _next) {
    spawned.push([...e.argv])
    yield { stream: 'stdout', text: `READY ${TOKEN} 51234\r\n` }
    await new Promise(() => undefined)
    return { value: { code: 0, signal: null } }
  })
  const fetched: { url: string; token: string; socketPath?: string }[] = []
  on('http.fetch', (_, e) => {
    const init = (e as { init?: { headers?: Record<string, string>; socketPath?: string } }).init ?? {}
    fetched.push({ url: String((e as { url?: unknown }).url), token: init.headers?.['x-change-review-token'] ?? '', ...(init.socketPath ? { socketPath: init.socketPath } : {}) })
    return { value: { status: 200, ok: true, headers: {}, text: '{"indexing":true}' } }
  })
  const ran: string[] = []
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    ran.push(args)
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'where node') return ok('C:\\Program Files\\nodejs\\node.cmd\r\nC:\\Program Files\\nodejs\\node.exe\r\n')
    if (args === 'where jdtls') return ok('C:\\tools\\jdtls\\bin\\jdtls.bat\r\n')
    if (args === 'cmd /d /s /c echo %USERPROFILE%') return ok('C:\\Users\\me\r\n')
    if (args.includes('rev-parse --show-toplevel')) return ok(`${WIN}\r\n`)
    if (args.includes('status')) return ok(' M src/A.java\0')
    if (args.includes('-- src/A.java')) return ok('diff --git a/src/A.java b/src/A.java\r\n@@ -1,3 +1,3 @@\r\n class A {\r\n-    Video v = null;\r\n+    Video v = dao.find(id);\r\n }\r\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: 'C:\\r\\app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (let i = 0; i < 5 && !spawned.length; i++) await ui.find({ key: 'files' })

  expect(spawned).toHaveLength(1)
  expect(spawned[0]).toEqual([
    // The .exe over the .cmd shim, with forward slashes; no Unix shell, mktemp or printenv is asked.
    'C:/Program Files/nodejs/node.exe', 'C:/Users/me/.claude/plugins/cache/change-review/hooks/jdtnav.cjs',
    'tcp', WIN, 'C:/tools/jdtls/bin/jdtls.bat',
    `${LOMBOK}/1.18.30/lombok-1.18.30.jar`, expect.stringMatching(/^C:\/Users\/me\/\.claude\/plugins\/data\/change-review\/jdtls\/app-[0-9a-f]{8}$/),
  ])
  expect(ran.some(a => /^(sh|mktemp|printenv) /.test(a))).toBe(false)
  // Questions go to the port the helper printed, with its token, over TCP.
  await ui.press({ key: 'w:new:2:19' })
  expect(fetched.length).toBeGreaterThan(0)
  expect(fetched.every(f => f.url === 'http://127.0.0.1:51234/' && f.token === TOKEN && !f.socketPath)).toBe(true)
  // The CRLF diff reads as plain lines: no stray carriage return in what the pane shows.
  expect(await ui.find({ type: 'Box', text: /Video v = dao\.find\(id\);$/ })).toBeDefined()
  expect((await ui.findAll({ type: 'Text' })).some(t => String(t.text ?? '').includes('\r'))).toBe(false)
  await ui.unmount()
})

test("asksForReview: a review prompt or command counts; this mod's own name and words like preview do not", () => {
  for (const yes of ['review my changes', 'Review PR #5', 'code-review', 'mattpocock-skills:code-review', '/review', 'please do a security review', 'reviewing the diff'])
    expect(asksForReview(yes)).toBe(true)
  for (const no of ['Live-test the change-review mod', 'open the change_review pane', 'call show_review_findings', 'preview the page', 'fix the build'])
    expect(asksForReview(no)).toBe(false)
  // The mod's name beside a real ask still counts.
  expect(asksForReview('use change-review to review PR #5')).toBe(true)
})

test('Go to definition follows the clicked word: on `region = var.region` the second region, not the key', async ($, on) => {
  const files: Record<string, string> = {
    'infra/variables.tf': 'variable "region" {\n  default = "eu-central-1"\n}\n',
    'infra/main.tf': 'provider "aws" {\n  region = var.region\n}\n',
  }
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', (_, e) => ({ value: Object.keys(files).some(f => seen(e).includes(f)) }))
  on('fs.read', (_, e) => ({ value: Object.entries(files).find(([f]) => seen(e).includes(f))?.[1] ?? '' }))
  on('process.run', (_, e) => {
    const args = e.argv.join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args.includes('rev-parse --show-toplevel')) return ok(`${ROOT}\n`)
    if (args.includes('status')) return ok(' M infra/main.tf\0')
    if (args.endsWith('ls-files')) return ok(`${Object.keys(files).join('\n')}\n`)
    if (args.includes('-- infra/main.tf')) return ok('diff --git a/infra/main.tf b/infra/main.tf\n@@ -1,3 +1,3 @@\n provider "aws" {\n-  region = "eu-central-1"\n+  region = var.region\n }\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'file:' + ROOT + '::infra/main.tf' })
  // Column 16 is the `region` after `var.`; column 3, the attribute key, has the same name and no definition.
  expect((await ui.find({ key: 'w:new:2:16' }))?.text).toBe('region')
  await ui.press({ key: 'w:new:2:16' })
  expect((await ui.find({ key: 'def:region' }))?.text).toBe('Go to definition')
  await ui.press({ key: 'def:region' })
  expect(await ui.find({ type: 'Text', text: /^to main\.tf · found by Terraform$/ })).toBeDefined()
  expect(await ui.find({ type: 'Box', text: /variable "region"/ })).toBeDefined()
  await ui.unmount()
})

test('pane helpers: the session note, view fingerprints, prose files', () => {
  expect(sessionNote(1)).toBe('1 repo changed in this session.')
  expect(sessionNote(2, true)).toBe("2 repos changed in this session. Also showing this session's repo.")
  const a = viewSig({ kind: 'hunks', hunks: ['@@ -1 +1 @@\n-a\n+b'] })
  expect(viewSig({ kind: 'hunks', hunks: ['@@ -1 +1 @@\n-a\n+b'] })).toBe(a)
  expect(viewSig({ kind: 'hunks', hunks: ['@@ -1 +1 @@\n-a\n+c'] })).not.toBe(a)
  expect(viewSig({ kind: 'empty' })).toBe(viewSig({ kind: 'text', text: '' }))
  for (const f of ['README.md', 'docs/guide.markdown', 'notes.txt', 'a/b.rst', 'LICENSE', 'pkg/CHANGELOG', 'x.adoc']) expect(isProse(f)).toBe(true)
  for (const f of ['src/a.ts', 'main.tf', 'ci.yml', 'Makefile', 'md.ts', 'licenses.go']) expect(isProse(f)).toBe(false)
})

test('a Markdown file is drawn as text: one run per line, no clickable words', async ($, on) => {
  on('command.register', () => ({ value: { command: 'changes' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: ROOT }))
  on('fs.list', () => ({ value: [] }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', (_, e) => {
    const args = e.argv.slice(2).join(' ')
    const ok = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args === 'rev-parse --show-toplevel') return ok(`${ROOT}\n`)
    if (args.startsWith('status')) return ok(' M README.md\0')
    if (args === 'branch --show-current') return ok('main\n')
    if (args.includes('-- README.md')) return ok('diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-old words\n+totals the cart for the checkout page\n')
    return ok('', 1)
  })
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'changes', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'totals the cart for the checkout page' })).toBeDefined()
  expect((await ui.findAll({ type: 'Button' })).some(b => b.key?.startsWith('w:new:1:'))).toBe(false)
  await ui.unmount()
})
