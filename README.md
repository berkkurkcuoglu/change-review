# change-review

An IntelliJ-style code review pane for Claude Code. `/changes` opens a pane beside the chat with a folder tree of changed files and their diff, unified or side by side. You comment on lines and send the comments to Claude, or post them to GitHub as a pull request review.

Claude Code only (it is a mod: hooks and a pane, no skills). Best in the desktop app; the terminal works too. Runs on macOS, Linux and Windows.

## Install

Try it from a clone: `claude --plugin-dir /path/to/change-review`. To install it for good, push this folder to a Git repository and add it as a marketplace (it ships its own `.claude-plugin/marketplace.json`):

```
/plugin marketplace add <owner>/<repo>
/plugin install change-review@change-review
```

## Commands

| Command | What it shows |
|---|---|
| `/changes` | The repos Claude changed in this session; else the session's repo; else every changed repo in the folder |
| `/changes all` or `/changes <folder>` | Every repo with uncommitted changes in that folder |
| `/changes pr <ticket>` | Every PR whose title holds the Jira key, e.g. `PROJ-123` (a Jira link works too), across your GitHub orgs |
| `/changes pr <link \| owner/repo#N \| #N>` | One pull request |
| `/changes pr done` | Removes the PR checkouts (keeps one with unposted comments or local edits) |
| `/changes setup` | Opens setup again: the stacks you work with and the tools they need |

A ticket key, Jira link or PR link also works without `pr`.

## Reviewing

- **Diff**: Changes or Whole file, Side by side or Unified; long lines wrap. Files Claude edited this session are marked ●.
- **Comments**: click a line number to comment. **Send to Claude** sends them all as one prompt.
- **Reviewed ticks**: tick files as reviewed; ticking the open file jumps to the next unticked one. Claude editing a file again unticks it.
- **Go to definition and usages**: click a name in the code for its menu: where it is used, **Go to definition** (and **Go to type** for a variable); where it is declared, **Show usages** (one usage opens directly; tests are left out). The target opens a few lines below the top, and **‹ Back** returns to where you were; a file without changes opens read-only. TS/JS uses the repo's own TypeScript (`node_modules/typescript`), so answers and colours match VS Code; other languages follow imports, the receiver's type, supertypes, overloads and Lombok accessors, and list the candidates when two places are equally likely. In the terminal, **Go to** on a line lists every name on it. Java gets IDE accuracy, Lombok included, once `jdtls` is on PATH (see Requirements): a review starts it for the checkouts whose Java it changes, each with its own index in the plugin's data folder (about a minute the first time; the rules answer meanwhile).
- **Infra files**: Terraform `var.`/`local.`/`module.`/`data.` and resource references go to their declaration in the same module (and `source` to the module); Helm `.Values.a.b` opens the key in `values.yaml` and each environment's values file, `include` goes to its `define`; workflows follow `inputs.`, `needs`, `steps.<id>` and `uses: ./…`. Declarations list their uses, and YAML/HCL is coloured with templates inside strings.
- **Setup**: on first use the pane asks which stacks you work with (ticked from your repos), shows what each needs here, and can ask Claude to install it; later a one-line hint shows when an open file's tool is missing.

## Pull requests

Each PR is checked out into its own git worktree in a `.change-review/` folder beside your clone (e.g. `~/dev/.change-review/my-service-pr-591`), so your branch and uncommitted work are not touched, and language servers can read it for go to definition. It uses your clone at `<folder>/<repo>` or beside the session's repo, or makes a clone under `~/.claude/change-review/clones/` (a full one: Claude Code turns off git's lazy fetching, which a partial clone needs).

- GitHub's line comments show under their lines.
- **Viewed** ticks stay in sync with GitHub's Viewed checkboxes.
- **Submit review…** posts your line comments as one review per PR (Comment, Approve or Request changes) after you confirm. GitHub only takes comments on lines inside the PR's diff.
- **Refresh** fetches new pushes.

## Code review findings

Findings show on their lines, with **Add as comment** and **Dismiss**:

- from any review that reports through Claude Code's findings tool, automatically;
- from any other review, automatically too: a review command or prompt (anything with "review" in it) makes the plugin tell Claude to send its findings through `show_review_findings`.

The order doesn't matter: run `/changes` before or after the review. Findings for a repo the pane doesn't list yet are kept and placed once `/changes` lists it, and a review that never sent its findings is asked for them when `/changes` opens.

Findings from a PR review open that PR's checkout (as `/changes pr` does), not your local changes. The PR comes from the `pr` field Claude sends with the findings, or else from the review prompt or command (a PR link, `owner/repo#N`, `PR #N`, `#N`, or a ticket key or Jira link, which opens every PR of that ticket).

## Requirements

- `git`
- The `gh` CLI, signed in (`gh auth login`), for PR mode
- Optional, for exact Go to and usages (setup offers to install them on first use):
  - Node.js, for TypeScript/JavaScript (it uses the repo's own `node_modules/typescript`): `brew install node`, your Linux package manager, or `winget install OpenJS.NodeJS.LTS` on Windows.
  - `jdtls`, for Java (needs Java 21+): `brew install jdtls` on macOS; elsewhere unpack a release from [eclipse.jdt.ls](https://github.com/eclipse-jdtls/eclipse.jdt.ls) and put its `bin` folder on PATH (on Windows that is `jdtls.bat`, which needs Python 3.9+).

The helpers answer only the mod that started them (a random token on every request): over a Unix socket on macOS and Linux, and over 127.0.0.1 on Windows. Files with CRLF line endings read as plain lines, and a file whose only change is its line endings is left out of the list. Nothing else needs setting up on Windows.

## Development

`claude plugin validate .` and `claude plugin test .` (tests in `hooks/review.test.tsx`).
