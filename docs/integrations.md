# Integrations

`dev` can connect these independent tools. None is required.

- [OMP](https://omp.sh) is the coding agent opened for a dev workspace.
- Tern and [HerdR](https://herdr.dev) are places the agent can run besides your current terminal.
- [QMD](https://github.com/tobi/qmd) is a local search engine for documentation and knowledge bases.

## Open OMP in a workspace

Install OMP if you do not have it yet:

```bash
mise use -g github:can1357/oh-my-pi
```

Then:

```bash
dev ws start gh-can1357-oh-my-pi
```

### Where it runs

A launcher decides where OMP runs. The first of these that applies wins:

1. `--in terminal|tern|herdr`
2. the `DEV_LAUNCHER` environment variable
3. `launcher = "tern"` (or `"herdr"`, `"terminal"`) in `~/.dev.toml`
4. inside a HerdR pane: `herdr`
5. inside a Tern pane: `tern`
6. an interactive terminal: `terminal`

A script or agent with none of these gets `LAUNCHER_REQUIRED`. A launcher that fails never falls back to another one.

- `terminal` runs OMP here, in the workspace directory, and returns its exit code. It needs a terminal, so it rejects `--json`.
- `tern` focuses the Tern tab already running OMP for the workspace, or opens a new one. It finds tabs that `dev` or `tern new` started with OMP, not an `omp` you typed into a shell. `TERN_EXE` overrides the `tern` executable.
- `herdr` reuses a ready OMP, starts OMP in a matching pane, or creates a named HerdR workspace and agent. It starts the HerdR server if needed; an interactive call from a normal terminal then hands that terminal to the HerdR client and returns when you close it. `--session <name>` picks one of several running sessions.

Install HerdR with `mise use -g herdr`, or on Windows from PowerShell:

```powershell
irm https://herdr.dev/install.ps1 | iex
```

To open the tab yourself, `dev ws start <workspace> --print --json` returns the directory and command without starting anything.

A partial name is enough when it identifies one workspace (`dev ws start adob`). When several workspaces match in an interactive terminal, `dev` asks which one to start. Inside a workspace, `dev ws start` with no argument targets that workspace.

The workspace's `ws.md` is the agent's brief. The root `AGENTS.md` written by `dev init` tells agents to read it first and to keep its Objective, Current Progress, Decisions and Next Steps current.

## Search labeled repositories with QMD

Install QMD through Mise, then put an indexing label on each repository that should be searchable. An `index:*` label keeps its repositories mirrored, since QMD indexes what is on disk:

```bash
mise use -g npm:@tobilu/qmd
dev label add index:docs https://github.com/can1357/oh-my-pi --sync
```

With no positional label, sync reconciles every assigned `index:*` label. An explicit label remains available for targeted automation. The command removes stale collections owned by those labels, adds missing collections, updates the index once, and embeds new chunks unless `--no-embed` is set.

```bash
dev qmd sync
dev qmd sync index:docs
dev qmd sync --no-embed
```

Collections are named `<label>--<checkout>`, so the example creates `index:docs--oh-my-pi`. Search it with `dev qmd search`, which takes dev's own options and hands QMD the options after `--`; `--json` asks QMD for JSON. For any other QMD command, use the passthrough:

```bash
dev qmd search "how are tools registered?" --json -- -c index:docs--oh-my-pi -n 10
dev qmd x query "how are tools registered?" -c index:docs--oh-my-pi --json -n 10
dev qmd x status
```

By default, the QMD registry is scoped to the dev root. To share the index with direct `qmd query` calls and a `qmd mcp` server, select QMD's global registry in `dev.yaml`:

```yaml
plugins:
  qmd:
    config_dir: global
```

Every word after `dev qmd x` is passed to QMD unchanged, including `--root`, `--json` and `--help`, and QMD's own output and exit status come back as they are. Put dev's options before `x`: `dev --root ~/work qmd x status`. `dev qmd sync --json` is dev's own command: it prints one JSON result, and a failed QMD step is the error `QMD_FAILED` (exit 4) with the step, its arguments and what QMD printed. Run `qmd --help` for the installed command reference and `qmd mcp` for the stdio server.

## Map a workspace's code with Graphify

[Graphify](https://pypi.org/project/graphifyy/) turns a repository into a graph of its functions, classes and files. `dev` can keep one map per repository in each workspace, uncommitted changes included, so you or your agent can ask where something is and who uses it:

```bash
mise use -g pipx:graphifyy
dev graph enable              # this workspace; -g for the whole root
dev graph sync                # map it now
dev graph query "chargeCard"
dev graph query "chargeCard" --mount checkout-api -- --depth 2
```

Automatic maps are off until you enable them. From then on, creating a workspace or adding a repository waits for its map: usually a few seconds, sometimes about 20, at most two minutes each. If Graphify fails or is not installed, the workspace is still created and you see a warning. Each question refreshes the map first and answers one repository at a time, with the direct neighbors of what you named; `-- --depth 2` goes one step further. When several symbols share the name, the answer lists them. A map can miss a call, and Luau support is weak, so confirm in the source.

The narrowest setting wins:

| Where                     | Turn it on or off                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| One workspace             | `dev graph enable` inside it, or with `--ws <name>`; `dev ws init --graphify` when creating it. Saved in `ws.md` |
| Workspaces from a workset | `graphify: true` or `false` in the workset in `dev.yaml`, copied to `ws.md`                                      |
| The whole root            | `dev graph enable -g`, saved in `dev.yaml`                                                                       |

`dev graph disable` takes the same options, and `--no-graphify` is the opposite of `--graphify`. `dev graph sync` and `dev graph query` work whatever these say. Set `plugins.graphify.command` in `dev.yaml` when Graphify is not on your `PATH`, for example `mise exec -- graphify`.

Maps live in the workspace's `.local/graphify/` and can be deleted at any time. `dev` only uses Graphify's local code parsing, never a model, and does not let it change your agents' settings.

## Run your code after a sync or label change

You load a local plugin by setting `plugins.<name>.module` in your root's `dev.yaml`:

```yaml
plugins:
  recorder:
    module: ./record-sync.mjs
```

You resolve a relative module path from the directory containing `dev.yaml`, not your current directory. You can also use an absolute path. Only plugins with a string `module` value load; `dev` does not scan directories. Your module loads when hooks are dispatched, not when you open help or build the built-in plugin list.

You default-export a `PluginFactory` with the signature `(base: PluginBase) => Plugin`. Your plugin's `name` matches the config key, `run(args)` returns a promise, and `hooks` holds optional event handlers. You read your remaining configuration through `base.config.plugins.<name>`; `base` also gives you the root, active workspace, UI, filesystem, and shell capabilities. Save this 10-line example as `record-sync.mjs`:

```js
import { join } from "node:path";
export default (base) => ({
  name: "recorder",
  run: async () => {},
  hooks: {
    "mirror:sync:after": async (_ctx, { updated }) => {
      await base.fs.writeText(join(base.root, "last-sync.json"), JSON.stringify(updated));
    },
  },
});
```

You receive these events after the corresponding command finishes its work:

| Event                    | Hook data                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `workspace:mounts:after` | `root`, `workspace`, `path`: a workspace was created, or gained or lost repositories |
| `mirror:sync:after`      | `root`, `updated` entries with `sourceKey` and `revision`                            |
| `label:add:after`        | `root`, `sourceKey`, `label`, `meta`                                                 |
| `label:rm:after`         | `root`, `sourceKey`, `label`                                                         |

You see a warning naming the plugin if its file is missing, import fails, default export is not a function, factory throws, or returned name differs from the config key. A built-in with the same name wins, and you see a warning instead of loading the external module. Hook failures also warn; neither loading failures nor hook failures stop your command or other plugins.

Your module runs with your user's permissions, including access to files, processes, and credentials available to that user. You only configure code you trust in your own `dev.yaml`; `dev` does not ask for a separate trust confirmation.

## Labels

A label names a set of repositories. Each one carries the label on its default branch or on a branch you choose, and the labels live on the `sources:` entries of `dev.yaml`. `dev label` shows every label and then asks what to do: add, edit fields, rename, or remove. Every step also has a scripted form:

```bash
dev label                                     # see every label, then pick an action
dev label add team:checkout checkout-api web  # repositories by URL, path, or name
dev label add docs wiki --ref internal        # one branch of a repository
dev label rm team:checkout web
dev label rename team:checkout team:payments  # also renames label_defs and workset members
dev label ls --json
```

Without arguments, `dev label add` asks for the label, lists the repositories from your provider inventory and from `dev.yaml`, and lets you choose a branch for the ones you select to customize. A repository `dev.yaml` does not declare yet is declared. When a repository is declared on several branches, a terminal asks which one; a script passes `--ref <branch>`.

Some labels keep their repositories mirrored. `index:*` labels do by default, and `label_defs` decides for any other label, by exact name or by a wildcard, the most specific winning:

```yaml
label_defs:
  team:*:
    mirror: true
  team:ops:*:
    mirror: false
```

A missing mirror is created by the next `dev mirror sync` or `dev sync --all`. `dev label add` offers to create it right away in a terminal, and `--sync` does it in a script. Taking a label off a repository never deletes its mirror; the command names the mirrors no label needs anymore.

Commands that work through several repositories attempt every one of them, then report what failed:

- `dev mirror sync` prints its whole result and exits 1 when a mirror could not be fetched, created, or updated. A mirror that is already up to date is not a failure.
- `dev ws update` exits nonzero with an error that carries `failures` (`{ path, code, message }`) and `mounts`, the outcome of every mount. One failure keeps its own code and next step; several report `BATCH_FAILED`. An update that is invalid as a whole, such as an untrusted hook, still stops before anything changes. `dev ws add` and `dev mirror add` take several repositories and report the same way; `mounts` or `mirrors` lists the ones they added.
- `dev mirror ls` and `dev ws status --refresh` exit 0 and say what they could not read: a mirror git cannot read carries `error` (`{ code, message }`), and a repository that could not be fetched is listed in `refreshFailures` (`{ source, code, message }`), its mounts compared with the last fetch.
- `dev qmd sync` adds the other collections and reindexes before it reports the first failure.

`dev mirror sync <repository>` exits 2 with `SOURCE_NOT_FOUND` when no mirror matches that repository; the error names the repository and points to `dev mirror ls`. An unfiltered sync with no mirrors remains successful. A checkout that lost its Git data gets it back from the local copy under `.dev/git` and carries `relinked: true`; when that copy is gone too, or the folder does not name one branch, sync reports `MIRROR_ADMIN_MISSING` without touching its files. Sync reports preserved local edits with the stash name, SHA, and `git -C "<path>" stash apply <sha>` recovery command.

When the remote replaced its history (a force push), a mirror follows it: the item in `updated` carries `rewritten` (`{ commits, backup }`), and the replaced commits stay in the local branch `backup` names. A mirror where someone committed is never moved; it stays in `skipped` as `DIVERGED` or `AHEAD_COMMITS`.

The same label drives `dev pr --label`, `dev ws init --label`, `dev mirror list --label`, and `dev qmd sync`.

## Put a label in a workset

A workset member names either one repository (`source`) or one label (`label`). A label member stands for every declared source carrying that label, each on its declared branch or pin and at its declared path, so a repository you label later joins the next workspace made from the workset. A repository listed on its own and reached again through a label is mounted once. A label no declared source carries is an error that names `dev label add <label>`.

```yaml
worksets:
  checkout-incident:
    description: Checkout incident triage
    members:
      - source: https://github.com/example/checkout-api.git
        ref: main
      - label: team:checkout
        reason: Everything the checkout team owns
```

`dev workset label add checkout-incident team:checkout` and `dev workset label remove` edit label members from a script; `dev workset manage` offers the same in a terminal. `dev ws init --label team:checkout` starts a workspace from a label alone, named `team-checkout`, and `--label` combines with `--workset` into one plan; several labels are comma-separated.

## Read sync failures in scripts

`dev sync --all --json` keeps each phase's partial result and lists failures as `{ component, code, message }`. Known Git, GitHub, and credential codes survive into this aggregate; an unclassified exception uses `FAILED`. A failed refresh, clone, or exception-backed checkout skip makes root sync exit nonzero, even when other repositories succeed. Ordinary skips such as `UP_TO_DATE` are not failures.

Nested failures carry the same semantic code:

- Provider `errors` contain `{ providerId, phase, code, message }`. The phase identifies credential resolution, inventory, or project data synchronization.
- Project data `errors` contain `{ phase, code, message }`, with `repository` for a pull request failure. Successful inventories and pull requests remain in their original order.
- Mirror `refreshFailures` contain `{ path, code, reason }`; label mirror `failures` contain `{ url, code, reason }`.
- Mirror `skipped` entries carry `code` only when an exception caused the skip. Business skips keep their existing reason values; stash recovery details remain in `stashed`.

For the unreleased major version, provider and project data `errors` change from strings to objects. Read `message` for text and `code` for classification; do not parse reason or message strings. Human output still shows the actionable message or reason, and returned error messages redact credentials.
