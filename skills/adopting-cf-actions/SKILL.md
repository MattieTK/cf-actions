---
name: adopting-cf-actions
description: Use when someone wants to run GitHub Actions jobs on Cloudflare, install or deploy cf-actions with the cf CLI or Wrangler, create its GitHub App, move a repository's CI onto Cloudflare-hosted runners (cf-1cpu, cf-2cpu, cf-4cpu), or work out why jobs on a new cf-actions install never start.
---

# Adopting cf-actions

## Overview

cf-actions is one Cloudflare Worker that starts a fresh Cloudflare container for each GitHub Actions job that asks for `runs-on: cf-2cpu`. Adopting it takes four steps: check it suits the repository, deploy the Worker, create and install a private GitHub App, then move jobs one at a time. The user must do two things in a browser: log in to Cloudflare and create the GitHub App. Everything else can be done from a terminal.

Source and full reference: https://github.com/MattieTK/cf-actions

## 1. Check it suits the repository

Do this first, and say so if it does not fit.

| Check | How | If not |
|---|---|---|
| Repository is private | `gh repo view --json visibility` | Stop. GitHub-hosted runners are free for public repos, and cf-actions refuses them by default |
| Jobs are Linux x64 and need at most 4 vCPU, 12 GiB RAM, 20 GB disk | `grep -rn "runs-on" .github/workflows` | Leave arm64, macOS, Windows and larger runners on GitHub |
| The account pays for Actions minutes | Ask the user | Within the included minutes there is nothing to save |
| Cloudflare account is on Workers Paid | Ask the user | Containers need it |
| Jobs do not lean on tools preinstalled on `ubuntu-latest` | Read the steps for tools used without a `setup-*` action | They work, but install those tools on every run. The image has git, `gh`, Docker, build-essential and Python 3 only |

Short jobs gain most, because GitHub rounds every job up to a whole minute.

Tell the user two things before they commit to it. The project describes itself as early, and anyone who can push a workflow to an enabled repository can run code in the Cloudflare account, with `sudo` and Docker.

## 2. Deploy the Worker

Needs Node.js 22 or newer, pnpm, and Docker running (the deploy builds the runner image locally).

Clone it into its own folder, outside the repository whose CI is moving, so the secrets file never lands in that repository:

```bash
git clone https://github.com/MattieTK/cf-actions ~/cf-actions && cd ~/cf-actions && pnpm install
```

Log in. This opens a browser, so ask the user to run it:

```bash
pnpm cf auth login        # or, for Wrangler: pnpm wrangler login
```

Then deploy:

```bash
pnpm quickstart           # deploys with cf
pnpm quickstart --wrangler
```

`pnpm quickstart` checks Docker and the login, generates `ADMIN_TOKEN` and `ENCRYPTION_KEY` into `.cf-actions-secrets`, deploys, waits for `/healthz` and prints the next steps. `pnpm quickstart --check` only checks. If the user can reach several Cloudflare accounts, pass `--account <id>`. Every other `cf` or Wrangler command takes the account from `CLOUDFLARE_ACCOUNT_ID=<id>` instead.

**Choosing the tool.** Use `cf` unless the user or their team works with Wrangler. Both configs describe the same Worker (`cloudflare.config.ts` and `wrangler.jsonc`). Once a Worker is deployed with one tool, keep using that tool: each tracks Durable Object migrations in its own way, and switching has not been tried. `cf` is in beta. The project's live deployment uses `cf`, and the Wrangler config has only been dry-run since October 2026.

**Secrets.**

- Never generate a new `ENCRYPTION_KEY` for a Worker that already has one. It encrypts the stored GitHub App key, and a new one makes every registered App unreadable. `pnpm quickstart` refuses to.
- `.cf-actions-secrets` is ignored by git. Tell the user to keep a copy in a password manager.
- Do not print `ADMIN_TOKEN` into the conversation. Tell the user which file it is in.

Later deploys keep the secrets: `pnpm cf deploy`, or `pnpm wrangler deploy`. A deploy does not replace containers that are mid-job. Add `--containers-rollout=none` when only the Worker or its settings changed.

## 3. Create and install the GitHub App

The user does this in a browser.

1. Open `https://<worker>.workers.dev/setup`. Any username, and `ADMIN_TOKEN` as the password.
2. Choose a personal account or an organisation, then confirm on GitHub.
3. Follow the link to install the App on the repositories that should use the runners.

| Installed on | Permissions it asks for |
|---|---|
| Organisation | Self-hosted runners: write, Actions: read |
| Personal account | Administration: write, Actions: read |

For a personal account, recommend installing on selected repositories only, because `Administration: write` covers other repository settings too. One deployment can hold several Apps, for example one per organisation.

## 4. Move jobs

Ask before pushing workflow changes or opening a pull request. Run every `gh` command below from the target repository, or add `-R <owner>/<repo>`.

Prove the install with the smoke test before touching real workflows. Copy `examples/smoke-test.yml` from the cf-actions clone into the target repository's `.github/workflows/`. It runs on `workflow_dispatch`, which GitHub only offers for workflows on the default branch, so it has to be merged there first. Then:

```bash
gh workflow run smoke-test.yml && sleep 10
```

```bash
gh run watch --exit-status "$(gh run list --workflow smoke-test.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

Then move real jobs, cheapest first. A repository variable lets the user switch back without another commit:

```yaml
runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}
```

```bash
gh variable set CI_RUNNER --body cf-2cpu     # on Cloudflare
gh variable delete CI_RUNNER                 # back on GitHub
```

Jobs that use Docker need changes, because containers share the host network: services answer on `localhost`, and buildx needs `driver: docker`. The `writing-cf-actions-workflows` skill has the rules. Use it for every workflow edit.

A job that waits for an environment approval gets its runner before the approval. Expect up to 10 minutes of idle container time for each such job.

## 5. Confirm and watch

The status page at the Worker's `/` URL (same login) lists each launch, with any error, and compares what the job could have cost on Cloudflare with what GitHub would have charged.

## When a job sits on "Waiting for a runner"

The Worker answers every webhook with its decision. The App's settings on GitHub, under Advanced → Recent Deliveries, show each response.

| Response or symptom | Cause | Fix |
|---|---|---|
| No deliveries at all | The App is not installed on the repository | Install it from the `/setup` page |
| `ignored: no cf-* size label` | `runs-on` is not exactly `cf-1cpu`, `cf-2cpu` or `cf-4cpu` | Fix the label |
| `ignored: unsupported labels: …` | A label other than the size, `self-hosted`, `linux` or `x64` | Remove it |
| `ignored: more than one cf-* size label` | Two size labels on one job | Keep one |
| `ignored: public repository (set ALLOW_PUBLIC_REPOS to allow)` | The repository is public | Make it private, or keep it on GitHub |
| `ignored: owner … is not in ALLOWED_OWNERS` | The owner is not allowed | Add it to `ALLOWED_OWNERS` (one comma-separated string) in both config files and redeploy |
| `unknown App` or `bad signature` | The Worker holds no matching credentials for that App | Create the App from this Worker's `/setup` page |
| `launching <runner>`, status page shows a launch error | Every container of that size is busy | Wait, or raise the instance limit. Launches retry for 3 hours, then show as failed, and the job stays queued until it is cancelled |
| `launching <runner>`, runner starts but the job stays queued (organisation) | The organisation's default runner group does not serve this repository | Allow the repository in that group, or set `RUNNER_GROUP_ID` |
| Stop reason `runner version too old: redeploy` | GitHub refuses runners over 30 days old | Bump `RUNNER_VERSION` and `RUNNER_SHA256` in `container/Dockerfile`, redeploy |

## When the deploy or setup fails

| Symptom | Fix |
|---|---|
| `Docker is not running` | Start Docker, then run `pnpm quickstart` again |
| `Not logged in to Cloudflare` | Ask the user to run the login command it names |
| `Could not tell whether the Worker already has secrets` | Fix the error printed under it (usually the wrong account). Do not work around it by generating secrets |
| `You can reach more than one Cloudflare account` | Add `--account <id>` |
| A plan or Containers error from Cloudflare | The account needs Workers Paid |
| Status page says `ADMIN_TOKEN is not configured` | The secrets were not uploaded: deploy once with `--secrets-file .cf-actions-secrets` |
| `/setup` says the link expired or was already used | Start again from `/setup`. Delete any half-created App in GitHub's Developer settings first |

## Changing settings

Settings live in both config files: `env` in `cloudflare.config.ts` and `vars` in `wrangler.jsonc`. The instance limit is on each container: `maxInstances` in `runnerContainer()` and `max_instances` under `containers`. Change both files, run `pnpm test` (a parity test fails when they differ), then redeploy.

| Setting | Default | Meaning |
|---|---|---|
| `ALLOWED_OWNERS` | empty | GitHub owners allowed to use the runners. Empty allows any account the App is installed on |
| `ALLOW_PUBLIC_REPOS` | `false` | Leave off. A pull request from anyone could run code on the account |
| `IDLE_TIMEOUT_MINUTES` | `10` | Stop a runner that has not picked up a job |
| `MAX_JOB_MINUTES` | `360` | Hard limit on one container's lifetime |
| `RUNNER_GROUP_ID` | `1` | Runner group for organisation runners. 1 is the default group |
| `maxInstances` / `max_instances` | `10` | Concurrent jobs per size |

## Removing it

Delete `CI_RUNNER` (or restore `runs-on`), uninstall and delete the GitHub App in GitHub's settings, then delete the Worker with the tool that deployed it: `pnpm cf workers delete cf-actions` or `pnpm wrangler delete`. Then ask the user to check the Containers page of the Cloudflare dashboard for the three `cf-actions-runner…` applications, and delete any that remain.
