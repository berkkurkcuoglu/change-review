<p align="center">
  <img src=".claude-plugin/icon.png" width="112" alt="change-review icon: two side-by-side diff panes and a comment bubble">
</p>

<h1 align="center">change-review</h1>

<p align="center">
  <b>Review what Claude changed, like you would in your IDE, without leaving Claude Code.</b><br>
  A side-by-side diff pane with line comments, go to definition, reviewed ticks and GitHub pull request reviews.
</p>

<p align="center">
  <img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code-plugin-d97757">
  <img alt="macOS, Linux, Windows" src="https://img.shields.io/badge/runs%20on-macOS%20%7C%20Linux%20%7C%20Windows-4c6ef5">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2ea44f">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#review-claudes-changes">Tour</a> ·
  <a href="#review-pull-requests">Pull requests</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#reference">Reference</a>
</p>

<p align="center">
  <img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/hero.gif" width="860" alt="Typing /changes opens a pane beside the chat with every changed file; a file opens side by side, then unified, then side by side again">
</p>

Claude edits a dozen files in a minute. Reading those changes in the chat, one tool call at a time, is slow and easy to get wrong. **change-review** puts them in one pane, the way your IDE's review view does: every changed file in a tree, each diff side by side, and everything you need to answer back on the exact line.

## Install

At the Claude Code prompt:

```
/plugin install change-review --marketplace berkkurkcuoglu/change-review
```

Answer `y` to add the marketplace, pick a scope, then start a new session and type `/changes`. From a shell instead: `claude plugin install change-review --marketplace berkkurkcuoglu/change-review`.

You need `git` on PATH, and for pull requests the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`. change-review is a Claude Code mod (hooks and a pane), so it runs inside Claude Code: best in the desktop app, and the terminal works too. For exact Go to in TypeScript and Java, see [optional tools](#optional-tools).

## Review Claude's changes

### Comment on a line, send it to Claude

Click a line number, write a note, and **Send to Claude** sends every comment as one prompt, with file and line.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/comment.gif" width="860" alt="Clicking a line number opens a comment box; Send to Claude sends the comment as a prompt">

### Go to definition, and back

Click any name for **Go to definition**, **Go to type** or **Show usages**. TypeScript answers come from your repo's own compiler, as in VS Code; [many other languages](#what-it-understands) work too.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/go-to-definition.gif" width="860" alt="Clicking loadUser offers Go to definition; user.ts opens at the function; Back returns to the diff">

### Tick files off as you go

**Mark as reviewed** ticks the file and opens the next one. Go to works in config as well as code: here, a Terraform variable.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/review-progress.gif" width="860" alt="Mark as reviewed ticks each file and opens the next; Go to definition also works in a Terraform file; the counter reaches 5/5 reviewed">

### Code review findings on their lines

Run `/code-review`, or ask for any review: the findings land under the lines they are about, with **Add as comment** and **Dismiss**.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/findings.gif" width="860" alt="After a code review, two findings appear under their lines; Add as comment turns each into a review comment, then Send to Claude sends them back">

## Review pull requests

### Open a PR

`/changes pr #1`, a PR link, `owner/repo#N`, or a ticket key such as `PROJ-123` for every PR of that ticket. Each PR is checked out in its own worktree, so your branch is never touched; **Viewed** ticks stay in sync with GitHub.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/pr-open.gif" width="860" alt="Typing /changes pr #1 opens the pull request in the pane, checked out in its own worktree; files open side by side and a Viewed tick syncs with GitHub">

### Let Claude review it, keep what you agree with

`/code-review pr #1` puts Claude's findings on the PR's own lines.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/pr-findings.gif" width="860" alt="/code-review pr #1 runs; the findings land under their lines in the PR; Add as comment keeps one, Dismiss drops another">

### Post one review to GitHub

Add your own comments next to the findings you kept, then **Submit review…**: Comment, Approve or Request changes, posted after you confirm. GitHub's comments then show under their lines.

<img src="https://github.com/berkkurkcuoglu/change-review/releases/download/media/pr-submit.gif" width="860" alt="A comment on line 7, more findings kept, then Submit review posts them to GitHub as one review; they come back as GitHub's own comments">

## Commands

| Command | Shows |
|---|---|
| `/changes` | The repos Claude changed in this session; else the session's repo; else every changed repo in the folder |
| `/changes all` or `/changes <folder>` | Every repo with uncommitted changes in that folder |
| `/changes pr <link \| owner/repo#N \| #N>` | One pull request |
| `/changes pr <ticket>` | Every PR whose title holds the ticket key, such as `PROJ-123` (a Jira link works too), in your GitHub account and organizations |
| `/changes pr done` | Back to local changes; removes the PR checkouts (keeps one with unposted comments or local edits) |
| `/changes setup` | Opens setup again: the stacks you work with and the tools they need |

A ticket key, Jira link or PR link also works without `pr`.

## Reference

### What it understands

Diffs, comments, reviewed ticks, findings and pull requests work for **any file in any git repo**. Go to definition and usages go as deep as each language allows:

| Files | Go to definition, type and usages |
|---|---|
| TypeScript, JavaScript | Exact, from the repo's own TypeScript (as in VS Code), colours included; built-in rules without Node.js or on TypeScript 7 |
| Java | Exact with jdtls, Lombok included; built-in rules meanwhile |
| Kotlin, Python, Go | Built-in rules: imports, the receiver's type, supertypes, overloads; candidates listed when two places are equally likely |
| Terraform, Helm, GitHub Actions | References to their declarations, values files, jobs and steps, and back |
| Most other languages | Best effort: common declaration patterns (`class`, `fn`, `def`, `func`, `const`, …) |
| Markdown and other text | Shown as plain text |

### Optional tools

Go to and usages work out of the box from built-in rules. For exact answers, add these; on first use a setup card shows what your stacks need and can ask Claude to install it:

- **Node.js**, for TypeScript and JavaScript. It uses the repo's own `node_modules/typescript` (TypeScript 6 or older; TypeScript 7 has no JavaScript language-service API yet). `brew install node`, your Linux package manager, or `winget install OpenJS.NodeJS.LTS`.
- **jdtls**, for Java. Current releases need Java 25 or newer; set `JAVA_HOME` to it if an older Java comes first on PATH. `brew install jdtls` on macOS; elsewhere unpack a release from [eclipse.jdt.ls](https://github.com/eclipse-jdtls/eclipse.jdt.ls) and put its `bin` folder on PATH (on Windows that is `jdtls.bat`, which also needs Python 3.9 or newer).

### The pane

- **Diff**: Changes or Whole file, Side by side or Unified; long lines wrap. Files Claude edited this session are marked ●, and **Claude's edits** shows only those. A file whose only change is its line endings (CRLF ↔ LF) is left out.
- **Comments**: click a line number to comment. **Send to Claude** sends them all as one prompt.
- **Reviewed ticks**: ticking the open file jumps to the next unticked one. Claude editing a file again unticks it.
- **Go to and usages**: click a name for its menu. Where it is used: **Go to definition**, and **Go to type** for a variable. Where it is declared: **Show usages** (a single usage opens directly; tests are left out). The target opens a few lines below the top, **‹ Back** returns, and a file without changes opens read-only. In the terminal, **Go to** on a line lists every name on it.
  - Java asks jdtls once it is installed. A review starts it for the checkouts whose Java it changes, each with its own index in the plugin's data folder (about a minute the first time; the rules answer meanwhile).
  - Infra: Terraform `var.`/`local.`/`module.`/`data.` and resource references go to their declaration in the same module (and `source` to the module). Helm `.Values.a.b` opens the key in `values.yaml` and each environment's values file; `include` goes to its `define`. Workflows follow `inputs.`, `needs`, `steps.<id>` and `uses: ./…`. Declarations list their uses, and YAML/HCL is coloured, templates inside strings included.
- **Setup**: on first use the pane asks which stacks you work with (ticked from your repos), shows what each needs on this machine, and can ask Claude to install it. Later, a one-line hint shows when an open file's tool is missing.

### Pull requests

- Each PR is checked out into its own git worktree in a `.change-review/` folder beside your clone (for example `~/dev/.change-review/my-service-pr-591`), so your branch and uncommitted work are not touched, and Go to can read it. It uses your clone at `<folder>/<repo>` or beside the session's repo, or else makes a full clone under `~/.claude/change-review/clones/`.
- GitHub's line comments show under their lines, and **Viewed** ticks stay in sync with GitHub's Viewed checkboxes.
- **Submit review…** posts your line comments as one review per PR after you confirm. GitHub only takes comments on lines inside the PR's diff, and doesn't let you Approve or Request changes on your own PR.
- **Refresh** fetches new pushes.

### Code review findings

Findings show on their lines, with **Add as comment** and **Dismiss**:

- from any review that reports through Claude Code's findings tool, automatically;
- from any other review too: when a prompt, command or skill asks for a review (the word "review", as in `/code-review` or "review my changes"), the mod tells Claude to send its findings through its `show_review_findings` tool. Its own name, `change-review`, doesn't count.

The order doesn't matter: run `/changes` before or after the review. Findings for a repo the pane doesn't list yet are kept and placed once it does, and a review that never sent its findings is asked for them when `/changes` opens.

Findings from a PR review open that PR's checkout, not your local changes. The PR comes from the `pr` field Claude sends with the findings, or else from the review prompt or command: a PR link, `owner/repo#N`, `PR #N`, `#N`, or a ticket key or Jira link, which opens every PR of that ticket.

### What it runs and what it sends

- **Programs it runs, and why**: `git` in the repos it shows, to list changes, read diffs and make PR worktrees; `gh` for pull requests; `node` with the bundled `hooks/tsnav.cjs`, which loads your repo's own TypeScript for Go to and colours; `jdtls` with the bundled `hooks/jdtnav.cjs`, for Java. On Windows it also uses `where` and `cmd` to find those tools and your home folder. It runs nothing else, and nothing it runs is downloaded.
- **GitHub**: only through `gh`, and only in PR mode. It reads PRs, their comments and Viewed state, and writes only Viewed ticks you set and reviews you confirm with **Submit review…**.
- **Credentials**: `git` and `gh` use their own sign-in (`gh auth login`). The mod never reads a token, a key or a credential from your environment.
- **Helpers**: the Node and jdtls helpers run on your machine and read only the repo they were started for. The mod sends them file paths, line and column numbers, and gets back places in your code. Each one answers only the mod that started it, with a random token on every request, over a Unix socket on macOS and Linux and over 127.0.0.1 on Windows. They stop when the session ends. Nothing leaves your machine this way.
- **Prompts to Claude**:
  - **Send to Claude**: your comments, each with its file, line and the code on that line.
  - A review's findings: when a review prompt or command runs, a note beside the review's first tool result asking Claude to send its findings through the mod's `show_review_findings` tool; and when `/changes` opens after a review that sent none, a prompt asking for them.
  - The setup card: an ask to install the tools you picked, which Claude does one by one with your approval.
- **What it watches**: every slash command and prompt you submit, only to notice that one asks for a review; they pass on unchanged. Each tool call's result, to mark the files Claude edits and to place a review's findings; during a review, it adds the findings note above to the first result. It never changes what a tool call does, and never a permission or a setting.
- **Stored**: your setup choices, in Claude Code's plugin storage; PR checkouts, until `/changes pr done`. Nothing else is stored or sent anywhere.

### Development

From a clone, run it without installing: `claude --plugin-dir /path/to/change-review`. Check and test it with `claude plugin validate .` and `claude plugin test .` (tests in `hooks/review.test.tsx`; they pass on any OS).

## License

[MIT](LICENSE)
