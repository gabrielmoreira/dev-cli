<h1 align="center">dev</h1>

<p align="center">
  <b>Every task gets its own folder. Switch without stashing.</b><br>
  The repositories it needs, on the right branches, with a note of where you stopped.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#why-it-is-quicker">Why it is quicker</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#better-with-tern">With Tern</a> ·
  <a href="docs/guide.md">Guide</a>
</p>

<p align="center">
  <a href="https://github.com/gabrielmoreira/dev-cli/releases"><img src="https://img.shields.io/github/v/release/gabrielmoreira/dev-cli" alt="Latest release"></a>
</p>

<p align="center">
  <img src="docs/assets/interrupted.gif" width="1000" alt="A terminal in the coupons workspace, with an edited file. One command turns a pull request into a second folder, review-214. After a visit there and back, the edited file is still in coupons.">
</p>

You are halfway through a feature that touches the app and its API. Someone needs a review on that same API.
Then checkout breaks, and you need the exact version production runs.

That is three versions of one repository at once. With `dev`, each task has its own folder, so you leave one open and walk into the next.

## Quick start

Install with [mise](https://mise.jdx.dev/) on macOS, Linux or Windows ([other ways](docs/setup.md#install)):

```sh
mise use -g github:gabrielmoreira/dev-cli
```

Choose where your work lives, and let `dev go` change folders:

```sh
dev init
eval "$(dev shell-init zsh)"     # also bash, fish and PowerShell
```

Then paste the URL of a repository or a pull request:

```sh
dev ws init https://github.com/cli/cli
dev go
```

You are in a folder with the code, ready to work. `dev` uses the `gh` or `az` login you already have.

## Why it is quicker

A review in the middle of your own work, with Git alone:

```sh
git stash
git fetch origin retry-payout
git switch retry-payout
# review it, then find your way back
git switch coupons
git stash pop
```

With `dev`:

```sh
dev ws init https://github.com/acme/payments-api/pull/214
```

Your feature stays open in the other folder, uncommitted files included.

`dev` downloads each repository once and shares it between tasks. Measured with [`cli/cli`](https://github.com/cli/cli):

|                             | Time  | Checkout |
| --------------------------- | ----- | -------- |
| `git clone`, every time     | 5.4 s | 114 MB   |
| `dev ws init`, first time   | 9.1 s | 27 MB    |
| `dev ws init`, after that   | 1.6 s | 27 MB    |
| `dev ws init` from a PR URL | 2.2 s | 27 MB    |

The first one is slower because `dev` also stores the shared copy, 173 MB here. It pays off from the second task. A pull request from a fork took 5 s.
One Windows machine, `dev` 6.4.0, one to three runs each.

## What you get

### Pick it up tomorrow

`dev sync` catches up with the remotes. It skips any repository where you have uncommitted changes or local commits, and tells you which.
Each folder also has a `ws.md`: the goal, the decisions and what comes next.

<p align="center">
  <img src="docs/assets/next-morning.png" width="900" alt="Left: dev sync skips web-app because it has uncommitted changes and finds payments-api up to date. Right: the ws.md note with objective, progress, decisions and next steps.">
</p>

### All the repositories of a task, together

Mix branches, tags and commits. Each task keeps its own versions. Names work once GitHub or Azure DevOps is connected; URLs always do:

```sh
dev ws init checkout-incident
dev go checkout-incident
dev ws add payments-api --tag v2026.12.1    # what production runs
dev ws add infra
dev ws add runbooks --readonly
```

If you start this way every time, save it once as a workset. The next incident is one command:

```sh
dev ws init incident-0919 --workset checkout-incident
```

### Your pull requests in the terminal

`dev pr` lists the ones you wrote and the ones waiting for your review, across GitHub and Azure DevOps.
Pick one to read it, open it or check it out. `dev wi` does the same for Azure DevOps work items.

### An agent that starts with the context

The goal is in `ws.md` and the code is one folder down, so a coding agent does not start from zero.
`dev start` opens [OMP](https://omp.sh) there, and any other agent can work in the same folder.

It can also ask across repositories:

```sh
dev graph query "who calls chargeCard"                          # the code of this task
dev qmd x query "how does production authentication work?"      # the docs you indexed
```

These use [Graphify and QMD](docs/integrations.md), both optional.

## Better with Tern

One agent per task is easy to start and hard to follow. [Tern](https://stencil.so/tern) with the
[dev plugin](https://github.com/gabrielmoreira/dev-tern-plugin) puts your workspaces beside the terminal, with the ones that need you on top.

<p align="center">
  <a href="https://github.com/gabrielmoreira/dev-tern-plugin"><img src="https://raw.githubusercontent.com/gabrielmoreira/dev-tern-plugin/main/docs/hero.png" width="1000" alt="Tern with a code diff in the terminal and the dev sidebar beside it. One agent is waiting for input, one has finished, two are working and one is idle."></a>
</p>

- **See who is waiting.** The status bar counts the agents that need you, finished or failed.
- **Go straight there.** Click one and you land in its tab.
- **Review from the sidebar.** Pull requests waiting for you come first, and **Check out** turns one into a workspace.

<p align="center">
  <img src="https://raw.githubusercontent.com/gabrielmoreira/dev-tern-plugin/main/docs/jump.gif" width="800" alt="Clicking dev in the status bar opens a list of workspaces. Clicking the one whose agent has finished goes to its tab.">
</p>

```sh
tern plugin install github.com/gabrielmoreira/dev-tern-plugin
```

The plugin uses the same folders as the command line, so you can move between the two.

## Everyday commands

| Command             | What it does                                         |
| ------------------- | ---------------------------------------------------- |
| `dev ws init <url>` | Start a task from a repository or a pull request     |
| `dev ws add`        | Add a repository to the task, from a list or by name |
| `dev go`            | Pick a task and go to its folder                     |
| `dev ls`            | List your tasks                                      |
| `dev status`        | Compare the folder with what the task declares       |
| `dev sync`          | Catch up with the remotes, leaving your edits alone  |
| `dev pr`            | See your pull requests and reviews                   |
| `dev start`         | Open a coding agent in the task                      |

Run `dev <command> --help` for the rest, or read the [command reference](docs/commands.md).

## Good to know

<details>
<summary><b>Is this <code>git worktree</code>?</b></summary>

Yes, underneath. Each repository is cloned once, and every folder is a worktree of it. `dev` adds one folder per task with several repositories in it,
the note, the pinned versions, the sync that skips your edits and the pickers.

</details>

<details>
<summary><b>What the words mean</b></summary>

<!-- concepts:start -->

| Concept        | What it is for                                                                              | How it differs                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **root**       | The folder where dev keeps your workspaces, mirrors and settings, `~/dev` by default.       | Most people need one; add another to keep one client's work apart.                                                                               |
| **provider**   | A connection to GitHub or Azure DevOps, so dev knows your repositories and pull requests.   | Without one, you work from repository URLs.                                                                                                      |
| **repository** | A Git repository on GitHub, Azure DevOps or any URL.                                        | dev never changes where it lives; it copies it into a workspace or a mirror.                                                                     |
| **workspace**  | A folder for one task: notes in `ws.md`, plus the repositories the task needs.              | A workset is a recipe; a workspace is what you work in.                                                                                          |
| **mount**      | One repository inside a workspace, on its own branch. You edit and commit here.             | A mirror is for reading; a mount is for changing.                                                                                                |
| **workset**    | A saved recipe for a workspace: which repositories, on which branches, and why.             | Start a workspace from it with `dev ws init --workset <name>`.                                                                                   |
| **label**      | A name for a group of repositories, like `team:payments`.                                   | A label groups repositories; a workset says what one task needs from them. `index:` labels also keep their repositories mirrored and searchable. |
| **mirror**     | A reference copy of a repository that dev keeps up to date, for reading, search and agents. | Do task work in a workspace mount, not in a mirror.                                                                                              |

<!-- concepts:end -->

</details>

<details>
<summary><b>Watch the full terminal demo</b> (under three minutes)</summary>

![dev CLI terminal demo](docs/assets/dev-cli-demo.gif?v=v5.4.1)

</details>

## Read more

- [Guide](docs/guide.md): the full walkthrough, with several repositories, worksets, labels and search.
- [Setup](docs/setup.md): other installers, credentials, several roots, each shell.
- [Integrations](docs/integrations.md): OMP, Tern, HerdR, QMD and Graphify.
- [Contributing](CONTRIBUTING.md): building, testing and the demo.

The pictures show made-up projects and names.
