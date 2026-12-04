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
| `PROTECT_RELEASE_TAGS` | `true` | keep newest carrier of every release tag |
| `ALWAYS_PROTECT_TAGS` | `latest` | tags that must always resolve |
| `PROTECTED_DIGESTS` | – | comma-separated digests to pin |
| `MAX_DELETE` | `4000` | hard ceiling per run |
| `CONCURRENCY` | `8` | parallel deletes / manifest lookups |

## In CI

Two scheduled workflows run weekly; both default to a dry run.

| Workflow | What it prunes |
| --- | --- |
| `ghcr-retention.yml` | container image versions |
| `actions-artifact-retention.yml` | Actions artifacts |

Both need:

- secret `GHCR_CLEANUP_PAT` — a PAT with `read:packages`, `delete:packages` and
  `repo`. A workflow `GITHUB_TOKEN` is an App token and cannot see user-scoped
  packages, so the GHCR job fails closed with an explicit message until this
  secret exists.
- variable `GC_ENABLE_DELETE=true` — second arming switch. Without it the jobs
  stay dry runs even when dispatched with `delete: true`.
- variables `GHCR_RETENTION_PACKAGES` / `ARTIFACT_RETENTION_REPOS` — default
  target lists. `ALL` or empty means every container package.

The artifact job degrades gracefully: with no PAT it falls back to
`GITHUB_TOKEN` and prunes only the repository it runs in.

### Stopping the backlog at the source

`reusable-prune.yml` is a `workflow_call` target: add it to the tail of any
publish job so a repository prunes itself after every release instead of
waiting for the weekly sweep.

```yaml
jobs:
  publish:
    # ... existing buildx push ...

  retention:
    needs: publish
    uses: JZKK720/ghcr-retention/.github/workflows/reusable-prune.yml@main
    with:
      packages: my-package-name
    secrets: inherit
```

## History

`history/retired-tags.md` records every tag and digest that existed before the
aggressive pass, so a retired version can still be traced or rebuilt.

## Tests

```bash
node --test scripts/
```

The planner is pure, so these cover wave clustering, tag protection, the grace
window and the "never strand a child" guarantee without touching the network.
