// GitHub pull requests through the `gh` CLI: finding a ticket's PRs, checking them out, threads, viewed state, reviews.

import type { EngineInterface } from 'claude-code'
import type { PrInfo, Side, Thread } from '../types'
import { host, lf, toSlash } from './host'

type Engine = EngineInterface

/** A command, its output with Windows line ends read as `\n`. */
async function run($: Engine, argv: string[], cwd?: string, stdin?: string, timeoutMs = 120000) {
  const r = await $.process.run(argv, { cwd, stdin, timeoutMs })
  return { ...r, stdout: lf(r.stdout), stderr: lf(r.stderr) }
}

// A first full clone or a refetch of a large repo can take minutes; the host allows at most 10.
const LONG = 600000

async function gh($: Engine, args: string[], cwd?: string, stdin?: string) {
  const r = await run($, ['gh', ...args], cwd, stdin)
  if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ') || `gh ${args[0]} failed`)
  return r.stdout
}

const META = 'id,number,url,title,headRefOid,headRefName,baseRefName,baseRefOid'

type Meta = { id: string; number: number; url: string; title: string; headRefOid: string; headRefName: string; baseRefName: string; baseRefOid: string }

async function meta($: Engine, owner: string, repo: string, number: number): Promise<Omit<PrInfo, 'worktree'>> {
  const m = JSON.parse(await gh($, ['pr', 'view', String(number), '-R', `${owner}/${repo}`, '--json', META])) as Meta
  return { owner, repo, number: m.number, url: m.url, title: m.title, nodeId: m.id, head: m.headRefOid, headRef: m.headRefName, base: m.baseRefName, baseSha: m.baseRefOid }
}

export const TICKET = /^[A-Z][A-Z0-9]+-\d+$/

/** The PRs an argument names: a PR link, `owner/repo#N`, `#N` in the session's repo, or a ticket key (open PRs first, else any). */
export async function resolvePrs($: Engine, given: string, sessionRepo: string): Promise<Omit<PrInfo, 'worktree'>[]> {
  let arg = given.trim()
  const link = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(arg)
  const short = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(arg)
  if (link || short) {
    const [, owner = '', repo = '', n = '0'] = (link ?? short) as RegExpExecArray
    return [await meta($, owner, repo, Number(n))]
  }
  const num = /^#?(\d+)$/.exec(arg)
  if (num) {
    if (!sessionRepo) throw new Error('A bare PR number needs a session inside its repo; use a PR link or owner/repo#N.')
    const nwo = JSON.parse(await gh($, ['repo', 'view', '--json', 'nameWithOwner'], sessionRepo)) as { nameWithOwner: string }
    const [owner = '', repo = ''] = nwo.nameWithOwner.split('/')
    return [await meta($, owner, repo, Number(num[1]))]
  }
  // A Jira link, or any text holding a ticket key, stands for that key.
  const ticket = /\b([A-Z][A-Z0-9]+-\d+)\b/.exec(arg)?.[1] ?? ''
  if (!ticket) throw new Error(`"${arg}" is not a PR link, owner/repo#N, #N, a ticket key like PROJ-123 or a Jira link.`)
  arg = ticket
  // Your own account and every organization you belong to: never all of GitHub, which a search with no owner would be.
  const [me, orgs] = await Promise.all([gh($, ['api', 'user', '--jq', '.login']), gh($, ['api', '--paginate', 'user/orgs', '--jq', '.[].login'])])
  const owners = [...new Set([me, ...orgs.split('\n')].map(o => o.trim()).filter(Boolean))]
  if (!owners.length) throw new Error('Could not tell which GitHub account to search; check `gh auth status`.')
  const search = async (state: string[]) =>
    JSON.parse(
      await gh($, ['search', 'prs', arg, ...owners.flatMap(o => ['--owner', o]), ...state, '--json', 'number,repository,title,state', '--limit', '30']),
    ) as { number: number; title: string; repository: { nameWithOwner: string } }[]
  // The search matches text loosely (PROJ-1 finds PROJ-12), so the key must stand alone in the title.
  const key = new RegExp(`(^|[^A-Za-z0-9])${arg}(?![0-9])`, 'i')
  let hits = (await search(['--state', 'open'])).filter(h => key.test(h.title))
  if (!hits.length) hits = (await search([])).filter(h => key.test(h.title))
  return Promise.all(
    hits.map(h => {
      const [owner = '', repo = ''] = h.repository.nameWithOwner.split('/')
      return meta($, owner, repo, h.number)
    }),
  )
}

function git($: Engine, cwd: string, args: string[]) {
  return run($, ['git', '--no-pager', ...args], cwd)
}

/** A local clone of owner/repo: `<folder>/<repo>` or the session's repo when their origin matches, else a partial clone under ~/.claude. */
async function findClone($: Engine, folder: string, sessionRepo: string, pr: Omit<PrInfo, 'worktree'>) {
  folder = toSlash(folder)
  sessionRepo = sessionRepo && toSlash(sessionRepo)
  const matches = async (dir: string) => {
    const r = await git($, dir, ['remote', 'get-url', 'origin']).catch(() => null)
    return !!r && r.exitCode === 0 && new RegExp(`[/:]${pr.owner}/${pr.repo}(\\.git)?/?$`, 'i').test(r.stdout.trim())
  }
  // The session may sit inside another repo, so its siblings count too.
  const parent = sessionRepo.slice(0, sessionRepo.lastIndexOf('/'))
  for (const dir of [`${folder}/${pr.repo}`, parent && `${parent}/${pr.repo}`, sessionRepo].filter(Boolean)) if (await matches(dir)) return dir
  const { home } = await host($)
  if (!home) throw new Error(`Could not find your home folder to clone ${pr.owner}/${pr.repo} into; clone it beside this session's repo instead.`)
  const dir = `${home}/.claude/change-review/clones/${pr.owner}/${pr.repo}`
  // Claude Code turns off git's lazy fetching, so a partial clone can't check a PR out: make it whole.
  if (await matches(dir)) {
    if ((await git($, dir, ['config', '--get', 'remote.origin.promisor'])).stdout.trim() !== 'true') return dir
    // The promisor marker stays until the full fetch succeeds, so an interrupted one is repaired next time.
    await git($, dir, ['config', '--unset', 'remote.origin.partialclonefilter'])
    $.ui.toast(`Downloading the rest of ${pr.owner}/${pr.repo} once; this can take a few minutes.`)
    const whole = await run($, ['git', '--no-pager', 'fetch', '--refetch', '--no-tags', 'origin'], dir, undefined, LONG)
    if (whole.exitCode !== 0) throw new Error(`git fetch --refetch failed in ${dir}: ${whole.stderr.trim()}`)
    await git($, dir, ['config', '--unset', 'remote.origin.promisor'])
    await git($, dir, ['config', '--unset', 'extensions.partialclone'])
    return dir
  }
  $.ui.toast(`Cloning ${pr.owner}/${pr.repo} once; this can take a few minutes.`)
  const cloned = await run($, ['gh', 'repo', 'clone', `${pr.owner}/${pr.repo}`, dir, '--', '--no-checkout'], undefined, undefined, LONG)
  if (cloned.exitCode !== 0) throw new Error(`Could not clone ${pr.owner}/${pr.repo}: ${(cloned.stderr || cloned.stdout).trim().split('\n').slice(-2).join(' ')}`)
  return dir
}

/**
 * Checks the PR's head out into its own worktree in `.change-review/` beside the clone, so the clone's branch and
 * uncommitted work stay untouched. Outside .git, which language servers skip, so go to definition can use them.
 * Again: moves it to the latest head.
 */
export async function checkout($: Engine, folder: string, sessionRepo: string, pr: Omit<PrInfo, 'worktree'>): Promise<PrInfo> {
  const clone = await findClone($, folder, sessionRepo, pr)
  const ref = `refs/change-review/pr-${pr.number}`
  const fetched = await git($, clone, ['fetch', '--no-tags', 'origin', `+refs/pull/${pr.number}/head:${ref}`, `+refs/heads/${pr.base}:refs/change-review/base-${pr.number}`])
  if (fetched.exitCode !== 0) throw new Error(`git fetch failed in ${clone}: ${fetched.stderr.trim()}`)
  const worktree = `${toSlash(clone).slice(0, toSlash(clone).lastIndexOf('/'))}/.change-review/${pr.repo}-pr-${pr.number}`
  const has = await git($, worktree, ['rev-parse', '--show-toplevel']).catch(() => null)
  const moved =
    has && has.exitCode === 0 && toSlash(has.stdout.trim()) === toSlash(worktree)
      ? await git($, worktree, ['checkout', '--quiet', '--detach', ref])
      : await git($, clone, ['worktree', 'add', '--quiet', '--detach', worktree, ref])
  if (moved.exitCode !== 0) throw new Error(`Could not check out ${pr.owner}/${pr.repo}#${pr.number}: ${moved.stderr.trim()}`)
  return { ...pr, worktree }
}

type ApiComment = { id: number; path: string; line: number | null; original_line: number | null; side: string; body: string; user: { login: string } | null; in_reply_to_id?: number }

/** The PR's line comments, replies after the comment they answer; a comment whose line moved away keeps its old line, marked outdated. */
export async function threads($: Engine, pr: PrInfo): Promise<Thread[]> {
  const out = await gh($, ['api', '--paginate', `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/comments?per_page=100`, '--jq', '.[]|@json'])
  return out
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as ApiComment)
    .map(c => ({
      id: String(c.id),
      repo: pr.worktree,
      file: c.path,
      line: c.line ?? c.original_line ?? 0,
      side: (c.side === 'LEFT' ? 'old' : 'new') as Side,
      author: c.user?.login ?? 'unknown',
      body: c.body,
      replyTo: c.in_reply_to_id ? String(c.in_reply_to_id) : '',
      isOutdated: c.line == null,
    }))
}

/** Paths the person has marked Viewed on GitHub. */
export async function viewed($: Engine, pr: PrInfo): Promise<string[]> {
  const paths: string[] = []
  let after = ''
  for (let page = 0; page < 30; page++) {
    const q = `query($o:String!,$r:String!,$n:Int!,$a:String){repository(owner:$o,name:$r){pullRequest(number:$n){files(first:100,after:$a){nodes{path viewerViewedState} pageInfo{hasNextPage endCursor}}}}}`
    const raw = JSON.parse(await gh($, ['api', 'graphql', '-f', `query=${q}`, '-f', `o=${pr.owner}`, '-f', `r=${pr.repo}`, '-F', `n=${pr.number}`, ...(after ? ['-f', `a=${after}`] : [])])) as {
      data: { repository: { pullRequest: { files: { nodes: { path: string; viewerViewedState: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string } } } } }
    }
    const files = raw.data.repository.pullRequest.files
    paths.push(...files.nodes.filter(f => f.viewerViewedState === 'VIEWED').map(f => f.path))
    if (!files.pageInfo.hasNextPage) break
    after = files.pageInfo.endCursor
  }
  return paths
}

export async function setViewed($: Engine, pr: PrInfo, path: string, isViewed: boolean) {
  const op = isViewed ? 'markFileAsViewed' : 'unmarkFileAsViewed'
  await gh($, ['api', 'graphql', '-f', `query=mutation($id:ID!,$p:String!){${op}(input:{pullRequestId:$id,path:$p}){clientMutationId}}`, '-f', `id=${pr.nodeId}`, '-f', `p=${path}`])
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'

/** Submits one review on the PR's head commit with its line comments. */
export async function postReview($: Engine, pr: PrInfo, event: ReviewEvent, body: string, comments: { file: string; line: number; side: Side; text: string }[]) {
  const payload = {
    commit_id: pr.head,
    event,
    body,
    comments: comments.map(c => ({ path: c.file, line: c.line, side: c.side === 'old' ? 'LEFT' : 'RIGHT', body: c.text })),
  }
  const out = await gh($, ['api', '-X', 'POST', `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews`, '--input', '-'], undefined, JSON.stringify(payload))
  return (JSON.parse(out) as { html_url?: string }).html_url ?? pr.url
}

/** Removes a PR's worktree and its refs; a worktree holding changes of its own is kept, and the answer says why. */
export async function removeCheckout($: Engine, pr: PrInfo): Promise<string> {
  const common = (await git($, pr.worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null))?.stdout.trim()
  if (!common) return ''
  const removed = await run($, ['git', `--git-dir=${common}`, 'worktree', 'remove', pr.worktree])
  if (removed.exitCode !== 0) return `${pr.repo}#${pr.number} kept: ${removed.stderr.trim().split('\n')[0] ?? 'git worktree remove failed'}`
  for (const ref of [`refs/change-review/pr-${pr.number}`, `refs/change-review/base-${pr.number}`]) await run($, ['git', `--git-dir=${common}`, 'update-ref', '-d', ref])
  return ''
}
