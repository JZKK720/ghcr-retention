# GHCR image retention

Keeps only the newest N **build stacks** per container package in the GitHub
Container Registry and prunes everything older, so the account stops
accumulating tens of GB of superseded images.

## Why "build stack" and not "image"

A multi-arch publish is one tagged index manifest plus one manifest per
platform:

```
ghcr.io/<owner>/cubecloud-agent-server:v0.18.15   <- tagged index  (has tags)
                                    sha256:bd18fb...  <- linux/amd64  (untagged)
                                    sha256:de7992...  <- linux/arm64  (untagged)
```

The platform manifests have **no tags** in the API. A "delete everything
untagged" sweep therefore deletes the layers that `:latest` still points at and
leaves a broken tag behind. This tool resolves index children first and treats
parent + children as one atomic unit.

## Retention rules

Always kept:

| Rule | Meaning |
| --- | --- |
| newest `KEEP_WAVES` stacks | default 3; a stack = one buildx push |
| newest carrier of each release tag | `v0.18.15`, `0.3.9`, `nightly`, ... |
| `ALWAYS_PROTECT_TAGS` | default `latest`; honoured even with release-tag protection off |
| children of any kept index | so no surviving tag resolves to a broken manifest list |
| `PROTECTED_DIGESTS` | escape hatch for a pinned digest |
| anything newer than the cutoff | cutoff = start of the oldest kept stack − `GRACE_HOURS` |

Churn tags never earn a release-tag slot: `sha-<c>`, `sha256-<digest>`, bare
40-hex, `amd64-<c>`, `arm64-<c>`, `pkg-<hash>`, plus derived forms whose base is
a real tag (`code-slim-56c7d4a`) or whose suffix is a commit id
(`main-17e48caf8a91`).

## Running it

Dry run is the default.

```bash
export GH_TOKEN=...          # needs read:packages (+ delete:packages to prune)
export GHCR_OWNER=<owner>
export PACKAGES=cubecloud-agent-server,od          # or ALL_PACKAGES=true
node scripts/ghcr-retention.mjs                     # report only
DELETE=true node scripts/ghcr-retention.mjs         # prune
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `KEEP_WAVES` | `3` | stacks preserved per package |
| `GRACE_HOURS` | `6` | never touch anything newer than cutoff |
| `WAVE_GAP_MINUTES` | `30` | gap that separates two build stacks |
| `MAX_VERSIONS_PER_PACKAGE` | `0` (off) | hard cap; survives a runaway single-stack burst |
| `PROTECT_RELEASE_TAGS` | `true` | keep newest carrier of every release tag |
| `ALWAYS_PROTECT_TAGS` | `latest` | tags that must always resolve |
| `PROTECTED_DIGESTS` | – | comma-separated digests to pin |
| `MAX_DELETE` | `4000` | hard ceiling per run |
| `CONCURRENCY` | `8` | parallel deletes / manifest lookups |

## In CI

Three workflows live here:

| Workflow | Purpose |
| --- | --- |
| `reusable-prune.yml` | `workflow_call` target — the one every publishing repo uses |
| `actions-artifact-retention.yml` | scheduled sweep of Actions artifacts |
| `ghcr-retention.yml` | manual/central sweep (disabled by default; needs a PAT to reach other repos) |

### How a repository self-prunes (the normal path)

Each publishing repository carries a five-line caller:

```yaml
name: ghcr retention
on:
  schedule:
    - cron: '0 5 * * 0'
  workflow_dispatch:
    inputs:
      delete: { type: boolean, default: false }

permissions:
  contents: read
  packages: write

jobs:
  pruner:
    uses: JZKK720/ghcr-retention/.github/workflows/reusable-prune.yml@main
    with:
      packages: my-package-name
      delete: ${{ inputs.delete }}
```

No secret, no PAT, no cross-repo checkout — the called workflow's
`GITHUB_TOKEN` inherits this repository's package admin.

### No PAT required for a repository's own packages

A repository's workflow `GITHUB_TOKEN` holds the **`admin` package role** for
the packages that repository publishes. That role is enough to read and delete
versions of user-scoped GHCR packages (`ghcr.io/<owner>/<name>`) through the
user-scoped REST endpoint:

```
DELETE /user/packages/container/<pkg>/versions/<id>   ->  204
```

Verified end to end with a plain App token and no personal access token:

| Scenario | Result |
| --- | --- |
| throwaway package, 4 pushes, `keep-waves=2` | 20 versions → **6** |
| `headroom-signatures` with `max-versions=24` | 39 → **24** |
| 16 publishing repos, one sweep each | **41 versions** deleted, no PAT |

`GET /user/packages` (listing *every* package) is still App-token-inaccessible
— it answers `400 Invalid argument`. So an App token can only manage packages
it already knows by name, which is exactly what a publish workflow does.

### Why one package can resist

`headroom` publishes ~20 tag names per push (`main`, `dev`, `slim`, `code-slim`,
… ) and its CI once pushed continuously for 61 minutes. That is **one** stack of
164 versions, so wave membership keeps it all. Two mitigations:

- `protect-release-tags: false` — stop pinning one version per tag name.
- `max-versions: 24` — hard cap, evicting an index and its platform children
  together. Its floor is then ~24 tagged indexes × multi-arch children.

### The one case that still needs a PAT

Sweeping **another** repository's packages from a central repo. Set
`GHCR_CLEANUP_PAT` (classic, `read:packages` + `delete:packages`) if you want
one repo to clean up everything. Without it, the scheduled job prunes only the
packages named in `GHCR_RETENTION_PACKAGES`, using its own token, and says so
in the log.

### Wiring

`reusable-prune.yml` is a `workflow_call` target and this repository is public,
so any of your repos can call it directly. Cross-repository `uses:` cannot reach
a **private** repo from a **public fork** (verified: `workflow was not found`),
which is why this repo is public and contains no secrets or credentials — only
tooling and a public tag/digest history. If you ever need it private again,
vendor the script instead:

```yaml
permissions:
  contents: read
  packages: write

jobs:
  prune:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          GHCR_OWNER: ${{ github.repository_owner }}
          PACKAGES: my-package-name
          DELETE: 'true'
        run: node scripts/ghcr-retention.mjs
```

If `scripts/` is gitignored in that repo, `git add -f` it.

## History

`history/retired-tags.md` records every tag and digest that existed before the
aggressive pass, so a retired version can still be traced or rebuilt.

## Tests

```bash
node --test scripts/*.test.mjs
```

The planner is pure, so these cover wave clustering, tag protection, the grace
window and the "never strand a child" guarantee without touching the network.
