# change-review

An IDE-style code review pane for Claude Code. `/changes` opens a pane beside the chat with a folder tree of changed files and their diff, unified or side by side. Comment on lines and send the comments to Claude, or post them to GitHub as a pull request review. Jump to definitions and usages, tick files as reviewed, and see code review findings on their lines.

It is a Claude Code mod (hooks and a pane, no skills), so it runs in Claude Code only: best in the desktop app, and the terminal works too. It runs on macOS, Linux and Windows.

## Install

At the Claude Code prompt:

```
/plugin install change-review --marketplace berkkurkcuoglu/change-review
```

Answer `y` to add the marketplace, then pick a scope. From a shell instead:

```
claude plugin install change-review --marketplace berkkurkcuoglu/change-review
```

Start a new session afterwards and type `/changes`.

## Requirements

- `git` on PATH.
- For pull requests: the [GitHub CLI](https://cli.github.com) (`gh`), signed in with `gh auth login`.
- Optional, for exact Go to and usages (the setup card offers to have Claude install them):
  - **Node.js**, for TypeScript and JavaScript. It uses the repo's own `node_modules/typescript` (TypeScript 6 or older; TypeScript 7 has no JavaScript language-service API yet, so those repos use the built-in rules). Install with `brew install node`, your Linux package manager, or `winget install OpenJS.NodeJS.LTS` on Windows.
  - **jdtls**, for Java (needs Java 21 or newer). `brew install jdtls` on macOS; elsewhere unpack a release from [eclipse.jdt.ls](https://github.com/eclipse-jdtls/eclipse.jdt.ls) and put its `bin` folder on PATH. On Windows that is `jdtls.bat`, which also needs Python 3.9 or newer.

Without them, Go to and usages still work from built-in rules for Java, Kotlin, TypeScript/JavaScript, Python, Go, Terraform, Helm and GitHub Actions.

## Commands

| Command | What it shows |
|---|---|
| `/changes` | The repos Claude changed in this session; else the session's repo; else every changed repo in the folder |
| `/changes all` or `/changes <folder>` | Every repo with uncommitted changes in that folder |
| `/changes pr <ticket>` | Every PR whose title holds the ticket key, such as `PROJ-123` (a Jira link works too), in your GitHub account and organizations |
| `/changes pr <link \| owner/repo#N \| #N>` | One pull request |
| `/changes pr done` | Removes the PR checkouts (keeps one with unposted comments or local edits) |
| `/changes setup` | Opens setup again: the stacks you work with and the tools they need |

A ticket key, Jira link or PR link also works without `pr`.

## Using the pane

- **Diff**: Changes or Whole file, Side by side or Unified; long lines wrap. Files Claude edited this session are marked ●. A file whose only change is its line endings (CRLF ↔ LF) is left out.
- **Comments**: click a line number to comment. **Send to Claude** sends them all as one prompt.
- **Reviewed ticks**: tick files as reviewed; ticking the open file jumps to the next unticked one. Claude editing a file again unticks it.
- **Go to definition and usages**: click a name for its menu. Where it is used: **Go to definition**, and **Go to type** for a variable. Where it is declared: **Show usages** (a single usage opens directly; tests are left out). The target opens a few lines below the top, **‹ Back** returns, and a file without changes opens read-only. In the terminal, **Go to** on a line lists every name on it.
  - TypeScript/JavaScript asks the repo's own TypeScript, so answers and colours match VS Code.
  - Java asks jdtls once it is installed, Lombok included. A review starts it for the checkouts whose Java it changes, each with its own index in the plugin's data folder (about a minute the first time; the rules answer meanwhile).
  - Other languages follow imports, the receiver's type, supertypes, overloads and Lombok accessors, and list the candidates when two places are equally likely.
- **Infra files**: Terraform `var.`/`local.`/`module.`/`data.` and resource references go to their declaration in the same module (and `source` to the module). Helm `.Values.a.b` opens the key in `values.yaml` and each environment's values file; `include` goes to its `define`. Workflows follow `inputs.`, `needs`, `steps.<id>` and `uses: ./…`. Declarations list their uses, and YAML/HCL is coloured, templates inside strings included.
- **Setup**: on first use the pane asks which stacks you work with (ticked from your repos), shows what each needs on this machine, and can ask Claude to install it. Later, a one-line hint shows when an open file's tool is missing.

## Pull requests

Each PR is checked out into its own git worktree in a `.change-review/` folder beside your clone (for example `~/dev/.change-review/my-service-pr-591`), so your branch and uncommitted work are not touched, and Go to can read it. It uses your clone at `<folder>/<repo>` or beside the session's repo, or else makes a full clone under `~/.claude/change-review/clones/`.

- GitHub's line comments show under their lines.
- **Viewed** ticks stay in sync with GitHub's Viewed checkboxes.
- **Submit review…** posts your line comments as one review per PR (Comment, Approve or Request changes) after you confirm. GitHub only takes comments on lines inside the PR's diff.
- **Refresh** fetches new pushes.

## Code review findings

Findings show on their lines, with **Add as comment** and **Dismiss**:

- from any review that reports through Claude Code's findings tool, automatically;
- from any other review too: when a prompt, command or skill asks for a review (the word "review", as in `/code-review` or "review my changes"), the mod tells Claude to send its findings through its `show_review_findings` tool. Its own name, `change-review`, doesn't count.

The order doesn't matter: run `/changes` before or after the review. Findings for a repo the pane doesn't list yet are kept and placed once it does, and a review that never sent its findings is asked for them when `/changes` opens.

Findings from a PR review open that PR's checkout (as `/changes pr` does), not your local changes. The PR comes from the `pr` field Claude sends with the findings, or else from the review prompt or command: a PR link, `owner/repo#N`, `PR #N`, `#N`, or a ticket key or Jira link, which opens every PR of that ticket.

## What it runs and what it sends

- **Commands on your machine**: `git` in the repos it shows; `gh` for pull requests; Node.js and jdtls helpers for Go to, when installed. On Windows it also uses `where` and `cmd` to find tools and your home folder.
- **GitHub**: only through `gh`, and only in PR mode. It reads PRs, their comments and Viewed state, and writes only Viewed ticks you set and reviews you confirm with **Submit review…**.
- **Helpers**: each one answers only the mod that started it, with a random token on every request, over a Unix socket on macOS and Linux and over 127.0.0.1 on Windows. They stop when the session ends.
- **Prompts to Claude**: your comments when you press **Send to Claude**; an ask for a review's findings, as described above; and, from the setup card, an ask to install the tools you picked, one by one with your approval.
- **Stored**: your setup choices, in Claude Code's plugin storage. Nothing else is stored or sent anywhere.

## Development

From a clone, run it without installing: `claude --plugin-dir /path/to/change-review`. Check and test it with `claude plugin validate .` and `claude plugin test .` (tests in `hooks/review.test.tsx`; they pass on any OS).
