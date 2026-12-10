# zarvhq/.github

Organization defaults and the shared CI components every zarvhq repository uses.
This repository is public: components take everything environment-specific (registry
paths, Argo CD apps, secrets) as inputs, and nothing here may hold a secret or an
internal hostname.

Pin a major version: `@v1`. Each release is tagged `vX.Y.Z`, and `v1` moves to the
latest compatible release.

## Rules every workflow follows

- **ARM first.** `runs-on: ubuntu-latest-arm64` (production is arm64 and ARM minutes cost
  less). x86 only with a stated reason in a comment: an amd64-only image (MSSQL), the
  Android SDK, or an artifact that ships for amd64.
- **Caches are written by the default branch only.** Pull requests and other branches
  restore main's cache read-only. GitHub keeps 10 GB of cache per repository and evicts
  the oldest entries first, so caches from branches push main's out.
- **Docker layer cache lives in the registry**, never `type=gha`.
- **Every job has `timeout-minutes`.**
- **No job that only runs for seconds** (notify, seal, tag): fold it into its neighbor.
  Every job is billed as at least one minute.
- **Pull request and branch workflows cancel superseded runs; deploys to main never do:**
  ```yaml
  concurrency:
    group: ${{ github.workflow }}-${{ github.ref }}
    cancel-in-progress: ${{ github.event_name == 'pull_request' }}
  ```
- **A push to main does not rerun checks a pull request already passed on the same
  tree** (`verified-tree`).

## Names

Every repository uses the same workflow files and names, so a run reads the same everywhere:

| File | `name:` | Jobs |
|---|---|---|
| `ci.yml` | CI | Test, Lint (one job when they are short) |
| `deploy-dev.yml` | Deploy dev | Deploy dev |
| `deploy-prod.yml` | Deploy prod | Check verified tree, Test, Build, Seal secret (env), Deploy, Notify failure |
| `deploy-version.yml` | Deploy version | Deploy <version> to <env> (calls the shared workflow) |
| `dev-lock.yml` | Dev lock | Dev lock (action) (calls the shared workflow) |
| `housekeeping.yml` | Housekeeping | Housekeeping |
| `sast.yml` | SAST | SAST and secrets (calls the shared workflow) |
| `dependabot-auto-merge.yml` | Dependabot auto-merge | auto-merge (calls the shared workflow) |

Cloudflare apps use `deploy.yml` (Deploy) with Deploy staging / Deploy production jobs.
Steps are short imperative phrases in sentence case: Check out, Set up Go, Run tests, Tag
version, Build and push image, Seal secret, Update zarv-applications, Roll out dev, Roll out
prod, Notify Slack.

## Components

| Component | Use |
|---|---|
| [`actions/setup-go`](actions/setup-go/action.yml) | Go plus module and build cache, saved from main only |
| [`actions/setup-node`](actions/setup-node/action.yml) | Node (and pnpm), store cache saved from main only, dependency install |
| [`actions/setup-playwright`](actions/setup-playwright/action.yml) | Playwright headless Chromium cached per Playwright version (saved from main only); apt only when the image lacks a library |
| [`actions/docker-build`](actions/docker-build/action.yml) | Native Buildx build and push with the layer cache in the registry |
| [`actions/seal`](actions/seal/action.yml) | Seals a Secret from `.github/sealed-secrets.yaml` (or installs kubeseal and yq only) |
| [`actions/argocd-rollout`](actions/argocd-rollout/action.yml) | Argo CD sync and health wait through Cloudflare Access |
| [`actions/verified-tree`](actions/verified-tree/action.yml) | Lets main skip checks its pull request already passed |
| [`actions/gitops-update`](actions/gitops-update/action.yml) | One commit of image bumps and SealedSecrets to the GitOps repository, retried on races |
| [`actions/version-tag`](actions/version-tag/action.yml) | SemVer tag and GitHub Release on main (rerun-safe); dev image versions on branches without git tags |
| [`actions/notify`](actions/notify/action.yml) | Slack result as the last step of a job, not a separate job |
| [`actions/dev-lock`](actions/dev-lock/action.yml) + [`dev-lock.yml`](.github/workflows/dev-lock.yml) | One branch at a time on the shared dev: a branch deploy claims it, a merge to main releases it, a manual workflow unlocks it |
| [`sast.yml`](.github/workflows/sast.yml) | Semgrep and Gitleaks on the changes of every PR and push, full scan weekly (CTL-014) |
| [`housekeeping.yml`](.github/workflows/housekeeping.yml) | Weekly prune of dev tags, stale caches and old deployments |
| [`deploy-version.yml`](.github/workflows/deploy-version.yml) | Manual redeploy or rollback of an existing version to dev or prod |
| [`dependabot-auto-merge.yml`](.github/workflows/dependabot-auto-merge.yml) | Merges Dependabot updates by policy once the other checks pass |

### setup-go

```yaml
- uses: zarvhq/.github/actions/setup-go@v1
  # with:
  #   working-directory: services/api
  #   cache-key: opencv     # only when the build cache really differs (tags, GOARCH)
- run: go test ./...
```

### setup-node

```yaml
- uses: zarvhq/.github/actions/setup-node@v1
  with:
    node-version-file: .nvmrc   # or node-version: 26
    # pnpm-version: "10"        # only without a packageManager field
- run: pnpm test
```

### setup-playwright

```yaml
- uses: zarvhq/.github/actions/setup-node@v1
- uses: zarvhq/.github/actions/setup-playwright@v1
  # with:
  #   working-directory: web
- run: npx playwright test
```

A job that never runs on main never saves the cache. Warm it from a main-only job with the
version from the lockfile, without installing the project:

```yaml
- uses: zarvhq/.github/actions/setup-playwright@v1
  with:
    version: 1.65.2
```

Installs the headless shell only (`--only-shell`): headed runs and `channel: "chromium"` need
the full browser and are not covered. The fonts `install-deps` would add (CJK, Thai) are skipped
with apt, so a suite that screenshots such text should run `playwright install-deps` itself.
Chromium gets DejaVu for the generic families either way (fontconfig prefers it over Liberation).

### docker-build

```yaml
- uses: google-github-actions/auth@v3
  with: { workload_identity_provider: ..., service_account: ... }
- run: gcloud auth configure-docker us-central1-docker.pkg.dev --quiet
- uses: zarvhq/.github/actions/docker-build@v1
  with:
    image: us-central1-docker.pkg.dev/${{ vars.GCP_PROJECT_ID }}/apps/my-service
    tags: |
      ${{ steps.version.outputs.tag }}
      latest
```

On Artifact Registry the cache is stored at `<host>/<project>/buildcache/<repo>/<name>:buildcache-<arch>`,
a repository apart from the images because their repository has immutable tags and the cache
tag is rewritten on every merge (the `buildcache` repository and its 30-day cleanup live in
zarv-infra-core). Other registries keep it at `<image>:buildcache-<arch>`. A failed cache
write never fails the build.

### seal and argocd-rollout

```yaml
deploy:
  runs-on: ubuntu-latest-arm64
  environment: prod
  timeout-minutes: 15
  steps:
    - uses: actions/checkout@v7
    - uses: zarvhq/.github/actions/seal@v1
      with:
        kubeseal-cert: ${{ secrets.KUBESEAL_CERT_PROD }}
        secrets-json: ${{ toJSON(secrets) }}
    # ... commit sealed-secret.yaml and the image tag to zarv-applications ...
    - uses: zarvhq/.github/actions/argocd-rollout@v1
      with:
        app: my-service
        server: ${{ secrets.ARGOCD_SERVER }}
        auth-token: ${{ secrets.ARGOCD_AUTH_TOKEN }}
        cf-client-id: ${{ secrets.CF_ACCESS_CLIENT_ID }}
        cf-client-secret: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
```

### version-tag, gitops-update and notify (a GKE service deploy)

```yaml
deploy:
  runs-on: ubuntu-latest-arm64
  environment: prod
  timeout-minutes: 20
  permissions: { contents: write }
  steps:
    - uses: actions/checkout@v7
    - id: version
      uses: zarvhq/.github/actions/version-tag@v1   # mode: preview on branches
    # ... build/alias the image with steps.version.outputs.tag, seal ...
    - uses: zarvhq/.github/actions/gitops-update@v1
      with:
        ssh-private-key: ${{ secrets.SERVICE_ACCOUNT_SSH }}
        images: |
          apps/prod/my-service my-service=${{ env.PROD_IMAGE }}:${{ steps.version.outputs.tag }}
        files: |
          sealed-secret.yaml apps/prod/my-service/sealed-secret.yaml
        message: my-service deploy ${{ steps.version.outputs.tag }}
    - uses: zarvhq/.github/actions/argocd-rollout@v1
      with: { app: my-service, ... }
    - if: always()
      uses: zarvhq/.github/actions/notify@v1
      with:
        webhook: ${{ secrets.SLACK_WEBHOOK }}
        status: ${{ job.status }}
        details: "Version: ${{ steps.version.outputs.tag }}"
```

Deploy concurrency: one group per environment, never cancelled
(`group: deploy-prod`, `cancel-in-progress: false`), so two merges or two branches never
sync the same Argo CD app at once.

### dependabot-auto-merge

```yaml
# .github/workflows/dependabot-auto-merge.yml in the repository
name: Dependabot auto-merge
on:
  pull_request:
    types: [opened, synchronize, reopened]
permissions: { contents: read, pull-requests: read, checks: read, statuses: read }
jobs:
  auto-merge:
    if: github.event.pull_request.user.login == 'dependabot[bot]' && github.actor == 'dependabot[bot]'
    uses: zarvhq/.github/.github/workflows/dependabot-auto-merge.yml@v1
    # with:
    #   version-updates: false            # security updates only
    #   hold-dependencies: "next,@sentry/*"
    secrets: inherit
```

### deploy-version

```yaml
# .github/workflows/deploy-version.yml in the repository: rollback or redeploy from the Actions tab
name: Deploy version
on:
  workflow_dispatch:
    inputs:
      environment: { type: choice, options: [dev, prod], required: true }
      version: { type: string, required: true, description: "e.g. v1.42.0" }
jobs:
  deploy:
    if: github.ref == 'refs/heads/main'
    uses: zarvhq/.github/.github/workflows/deploy-version.yml@v1
    with:
      environment: ${{ inputs.environment }}
      version: ${{ inputs.version }}
      image: ${{ vars.GCP_REGISTRY }}/${{ inputs.environment == 'prod' && vars.PROD_GCP_PROJECT_ID || vars.DEV_GCP_PROJECT_ID }}/apps/my-service
      argocd-server: ${{ inputs.environment == 'prod' && vars.ARGOCD_SERVER_PROD || vars.ARGOCD_SERVER_DEV }}
    secrets:   # only what it uses, rather than inherit
      DEV_GCP_SERVICE_ACCOUNT: ${{ secrets.DEV_GCP_SERVICE_ACCOUNT }}
      PROD_GCP_SERVICE_ACCOUNT: ${{ secrets.PROD_GCP_SERVICE_ACCOUNT }}
      SERVICE_ACCOUNT_SSH: ${{ secrets.SERVICE_ACCOUNT_SSH }}
      ARGOCD_TOKEN_DEV: ${{ secrets.ARGOCD_TOKEN_DEV }}
      ARGOCD_TOKEN_PROD: ${{ secrets.ARGOCD_TOKEN_PROD }}
      CF_ACCESS_CLIENT_ID: ${{ secrets.CF_ACCESS_CLIENT_ID }}
      CF_ACCESS_CLIENT_SECRET: ${{ secrets.CF_ACCESS_CLIENT_SECRET }}
      SLACK_WEBHOOK: ${{ secrets.SLACK_WEBHOOK }}
```

Call it from main only (`if: github.ref == 'refs/heads/main'` on the job). It checks the version exists in the target registry, moves only the image (sealed secrets
stay), and shares the `deploy-dev` / `deploy-prod` concurrency group with the pipelines.

### dev-lock

```yaml
# deploy-dev.yml, first step of the deploy job (permissions: contents: write, actions: write)
- uses: zarvhq/.github/actions/dev-lock@v1
  with: { action: claim }
# deploy-prod.yml, any job that always runs (permissions: contents: write)
- uses: zarvhq/.github/actions/dev-lock@v1
  with: { action: release }
```

Another branch holding dev cancels the deploy (reported as cancelled, with the holder's name).
Deploy dev and Deploy prod both ignore docs-only pushes (`paths-ignore: ["**.md", docs/**]`),
so a docs change never claims dev and every claim is released by the merge that deploys it.
The manual `Dev lock` workflow (see the header of `.github/workflows/dev-lock.yml`) shows,
releases or claims it.

### verified-tree

```yaml
# Pull request: record the tree once every check passed.
mark-verified:
  if: github.event_name == 'pull_request'
  needs: [lint, test]
  runs-on: ubuntu-latest-arm64
  timeout-minutes: 2
  permissions: { statuses: write }
  steps:
    - uses: zarvhq/.github/actions/verified-tree@v1
      with: { mode: mark }

# Push to main: skip lint/test when the same tree was verified.
precheck:
  if: github.event_name == 'push'
  runs-on: ubuntu-latest-arm64
  timeout-minutes: 2
  permissions: { contents: read, pull-requests: read, statuses: read }
  outputs:
    verified: ${{ steps.check.outputs.verified }}
  steps:
    - id: check
      uses: zarvhq/.github/actions/verified-tree@v1
      with: { mode: check }
```

Jobs that `needs` a skipped check must say so in their condition, for example
`if: ${{ !cancelled() && (needs.precheck.outputs.verified == 'true' || needs.test.result == 'success') }}`.

### housekeeping

```yaml
# .github/workflows/housekeeping.yml in the repository
name: Housekeeping
on:
  schedule: [{ cron: "0 4 * * 1" }]
  workflow_dispatch:
permissions:
  actions: write
  contents: write
  deployments: write
  pull-requests: read # cache pruning keeps the caches of open pull requests
jobs:
  housekeeping:
    uses: zarvhq/.github/.github/workflows/housekeeping.yml@v1
    # with:
    #   keep-dev-tags: 20
    #   deployment-max-age-days: 14
    #   cloudflare-pages-projects: '["my-app-staging"]'
    #   cloudflare-keep-deployments: 10 # newest kept per project and environment: rollback points
    secrets: inherit
```

Workflow run history is never deleted: it is the audit trail of every deploy. Log
retention is an organization setting.

### sast

**Every repository has it, new ones from day one.** Add it from the organization template
(Actions → New workflow → SAST), which writes [`workflow-templates/sast.yml`](workflow-templates/sast.yml)
to `.github/workflows/sast.yml`. Keep that file name: the security program's evidence
(zarvhq/security, EVD-004) looks for it and for a successful run in the last 35 days, which
the weekly scan guarantees. Frontends included: Semgrep covers JS, TS and Vue, and a secret
in a frontend ends up in a public bundle.

A pull request scans only what it adds (Semgrep against its base, Gitleaks over its
commits), a push only before..after, and the weekly or manual run the whole tree and git
history. Reports are the run's `sast-sarif` artifact. Keep `enforce: false` for the first
month, then set `enforce: true`: a secret or an ERROR-severity Semgrep finding fails the job.

## Developing

Run `actionlint` before pushing. CI runs it plus smoke tests of the actions on x86 and
ARM runners (`tests/fixtures`).
