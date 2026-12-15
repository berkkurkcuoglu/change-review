/** The first-use setup as the pane holds it; `state` is what $.store keeps between sessions. */
export type SetupView = {
  state: { done: boolean; stacks: SetupStack[]; dismissed: string[] }
  tools: { jdtls: boolean; node: boolean } | null
  isOpen: boolean
  picked: SetupStack[]
}
export type SetupStack = 'java' | 'ts' | 'kotlin' | 'python' | 'go' | 'terraform' | 'helm' | 'actions'

/** A pull request under review, checked out at `worktree`. */
export type PrInfo = {
  owner: string
  repo: string
  number: number
  url: string
  title: string
  /** GraphQL id, for the Viewed marks. */
  nodeId: string
  /** The head commit reviews are posted on. */
  head: string
  headRef: string
  base: string
  baseSha: string
  worktree: string
}

/** `pr` when the repo is a pull request's checkout. */
export type Repo = { name: string; path: string; pr?: PrInfo }

export type FileChange = {
  /** Relative to the repo root. */
  path: string
  /** The original path of a rename. */
  from?: string
  /** One-letter status: M, A, D, R, ?. */
  status: string
}

/** One repo's part of the file list. */
export type RepoGroup = {
  name: string
  path: string
  pr?: PrInfo
  /** The branch, or what the branch is compared with. */
  label: string
  files: FileChange[]
  error: string
}

/** head: working tree vs HEAD. base: the branch's commits since it left the default branch. */
export type DiffMode = 'head' | 'base'

export type Layout = 'unified' | 'split'

export type DiffView =
  | { kind: 'empty' }
  | { kind: 'hunks'; hunks: string[] }
  | { kind: 'text'; text: string }

export type Side = 'old' | 'new'

/** The open file; empty strings when none is open. */
export type Selected = { repo: string; file: string }

export type ReviewComment = {
  id: string
  repo: string
  file: string
  side: Side
  line: number
  code: string
  text: string
}

/** Where a name is defined, and which lookup found it. */
/** A place in a file: absolute path, 1-based line, the line's text. */
export type Place = { path: string; line: number; text: string }

/** Where a name is defined, and which lookup found it; `choices` lists every candidate when it is ambiguous. */
export type Definition = { name: string; path: string; line: number; via: string; choices: Place[]; typeDef?: Place & { typeName: string } }

/** A list of places under the picked line: a name's candidate definitions or its usages. */
export type Chooser = { title: string; items: Place[]; side: Side; line: number }

/** The line whose names show as go-to-definition chips, once looked up; line 0 when none. */
/** `word` set: the menu of one clicked name; empty: every name on the line. */
/** `wordCol` is the clicked word's column (1-based), absent for a whole-line pick and in values an earlier version kept. */
export type Pick = { side: Side; line: number; text: string; isResolving: boolean; found: Definition[]; declared: string[]; word: string; wordCol?: number }

/** A place to come back to after following a definition. */
export type Stop = { repo: string; file: string; top: number; peek: Selected; whole: boolean; side: Side; line: number }

/** A GitHub line comment on a PR; `replyTo` is the id it answers, empty for a thread's first. */
export type Thread = { id: string; repo: string; file: string; line: number; side: Side; author: string; body: string; replyTo: string; isOutdated: boolean }

/** A code review's finding, placed on a line of a listed repo. */
export type Finding = { id: string; repo: string; file: string; line: number; title: string; detail: string; severity: string }

/** The line a comment is being written for; line 0 when none is. */
export type Draft = { side: Side; line: number; code: string }

declare module 'claude-code' {
  interface PluginState {
    'change-review': {
      /** The repos the pane lists. */
      listed: Shaped<Repo[]>
      groups: Shaped<RepoGroup[]>
      /** Repo paths folded shut in the file list. */
      collapsed: string[]
      selected: Shaped<Selected>
      mode: DiffMode
      layout: Layout
      onlyClaude: boolean
      /** The folder tree is hidden to give the diff the room. */
      hideList: boolean
      /** The diff shows the whole file around the changes, not three lines of context. */
      wholeFile: boolean
      message: string
      diff: DiffView
      /** The first diff row the code area shows. */
      diffTop: number
      /** The first file-tree row the files panel shows. */
      listTop: number
      /** Absolute paths Claude edited this session. */
      touched: string[]
      /** Absolute paths ticked as reviewed; a file Claude edits again drops off. */
      reviewed: string[]
      /** Repo roots holding a file Claude edited this session. */
      changedRepos: string[]
      /** What the pane lists: this session's changed repos, every changed repo in a folder, or pull requests. */
      scope: 'session' | 'folder' | 'pr'
      comments: Shaped<ReviewComment[]>
      pick: Shaped<Pick>
      /** A file without changes opened by following a definition; empty strings when none. */
      peek: Shaped<Selected>
      trail: Shaped<Stop[]>
      /** The new-side line a definition jump landed on, highlighted; 0 when none. */
      landed: number
      /** GitHub line comments of the PRs listed. */
      threads: Shaped<Thread[]>
      findings: Shaped<Finding[]>
      /** Findings whose repo no listing held yet, as reported; placed by the next listing. */
      pendingFindings: Record<string, unknown>[]
      /** A code review ran this session and none of its findings reached the pane yet. */
      reviewUnshown: boolean
      /** The pull request the latest review prompt or command named; empty when none. */
      reviewPr: string
      /** The submit-review card is open. */
      isPosting: boolean
      reviewEvent: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'
      /** Which lookup found the definition the last jump landed on. */
      landedVia: string
      /** The name being looked up, shown while it is; empty otherwise. */
      looking: string
      /** Candidate definitions or usages listed under the picked line. */
      chooser: Shaped<Chooser>
      /** The compiler's colour classes of the open file, by line. */
      colors: Shaped<{ at: string; lines: Record<string, [number, number, string][]> }>
      /** Setup: the saved choices, this machine's tools, and the card while open with its ticked stacks. */
      setup: Shaped<SetupView>
      draft: Shaped<Draft>
    }
  }
}
