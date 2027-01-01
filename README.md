# cf-actions

Run GitHub Actions jobs on Cloudflare Containers in your own Cloudflare account.

You deploy one Worker. It creates a private GitHub App for you, then starts a fresh container for every job that asks for it with `runs-on: cf-2cpu`. The container runs GitHub's own runner for exactly one job and exits. Secrets, `GITHUB_TOKEN` and OIDC work exactly as on GitHub-hosted runners, because GitHub hands them to the runner directly.

> **Status: early.** It has run real CI for a handful of private repositories since October 2026, and most of the behaviour it depends on has been tested on Cloudflare (see [Tested on Cloudflare](#tested-on-cloudflare)). A few things still have not (see [Known unknowns](#known-unknowns)).

## When this saves money

Cloudflare bills CPU only while it is busy, memory and disk for the whole time the container runs, all per 10 ms. GitHub bills the whole machine and rounds every job up to a whole minute. With published prices (October 2026):

| Size | Cloudflare instance | GitHub equivalent | GitHub per min | Cloudflare per min, CPU always busy | Cloudflare per min, CPU 30% busy |
|---|---|---|---|---|---|
| `cf-1cpu` | 1 vCPU, 6 GiB, 12 GB | `ubuntu-slim` | $0.002 | ~$0.0021 | ~$0.0013 |
| `cf-2cpu` | 2 vCPU, 8 GiB, 16 GB | Linux 2-core | $0.006 | ~$0.0037 | ~$0.0020 |
| `cf-4cpu` | 4 vCPU, 12 GiB, 20 GB | Linux 4-core | $0.012 | ~$0.0067 | ~$0.0033 |

CI jobs spend a lot of time waiting on downloads and I/O, so real CPU use is usually well under 100%. Short jobs gain the most: a 15-second lint job costs a full minute on GitHub.

It is not worth it when:

- **The repository is public.** GitHub-hosted runners are free for public repos, and self-hosted runners on public repos let anyone who opens a pull request run code on them. Public repos are refused by default.
- **You are within GitHub's included minutes** (2,000–3,000 a month on most plans).
- **A job needs more than 4 vCPU / 12 GiB / 20 GB disk, or arm64.** `cf-4cpu` is the largest size here, and Cloudflare Containers are amd64 only.
- **A job depends heavily on tools preinstalled on `ubuntu-latest`.** This image is about 1.65 GB rather than GitHub's ~60 GB. It includes git, the GitHub CLI, Docker, build-essential and Python 3. Jobs that need other tools spend extra time installing them on every run.

The dashboard shows, for each job, the most it could have cost on Cloudflare next to what GitHub would have charged, so you can check these numbers against your own workloads.

## How it works

```
GitHub ──workflow_job webhook──▶ Worker ──▶ JobRunner Durable Object (one per job)
                                   │              └─▶ Container: dockerd + GitHub runner (--jitconfig)
                                   ├──▶ AppRegistry DO (GitHub App credentials, encrypted)
                                   ├──▶ JobLedger DO (history for the dashboard and the backstop)
                                   └─ cron, every minute: redeliver failed webhooks, retry stuck launches, check open runs
```

1. A job with `runs-on: cf-2cpu` is queued. GitHub sends a `workflow_job` webhook to the Worker.
2. The Worker checks the signature and the labels. It then asks GitHub for a single-use ("just-in-time") runner registration and starts a container with it.
3. The runner picks up the job, runs it and exits, and the container stops with it.
4. A watchdog in each Durable Object stops containers that never get a job (after 10 minutes, once GitHub confirms the runner is idle) or that exceed the maximum job time (6 hours).

Missed webhooks are redelivered by the cron backstop, and duplicate deliveries are harmless because each job maps to exactly one Durable Object.

### Jobs that wait for an environment approval

GitHub sends `queued` for a job before its environment approval and again once it is approved, so the Worker cannot tell from the first one that the job has to wait. It launches a runner straight away:

- **Approved within the idle timeout (10 minutes):** that runner picks the job up.
- **Approved later:** the watchdog has already stopped the idle runner. The second `queued` finds it stopped without having run a job, so the Durable Object checks with GitHub that the job is queued and launches a new runner for it, named with an attempt suffix (`cf-2cpu-<job>-2`). If the approval lands while the idle container is still shutting down, the backstop launches the new runner within a few minutes instead.

Each attempt has its own row on the dashboard's Runners page, so the idle time of the first runner still counts towards cost. Expect up to 10 minutes of idle container time per approval-gated job.

## Install

You need a Cloudflare account on the Workers Paid plan, which Containers require, with [Zero Trust](https://developers.cloudflare.com/cloudflare-one/setup/) turned on (it has a free plan). Cloudflare Access protects the dashboard and setup pages.

### 1. Deploy the Worker

There are two ways to do it.

#### With the setup script

Docker must be running, because the deploy builds the container image on your machine.

```bash
pnpm install
```

```bash
pnpm cf auth login
```

```bash
pnpm setup-worker
```

The script asks for two things, and pressing Enter accepts the default for both:

- **The encryption key**, which protects the GitHub App's private key at rest. By default it generates one.
- **Who can open the dashboard and setup pages**: email addresses, `@domains`, or by default every member of the Cloudflare account.

It then deploys the Worker and creates two Access applications: one that protects the whole Worker, and one that lets GitHub reach `/webhook` without signing in. It is safe to run again. It keeps an encryption key and Access applications that already exist. Set `CLOUDFLARE_ACCOUNT_ID` to skip the account question.

Later deploys need only `pnpm cf deploy`.

#### With the Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MattieTK/cf-actions)

Cloudflare copies this repository to your GitHub account, builds the image and deploys it, and deploys again on every push. On the form:

1. Choose **Create private Git repository**.
2. For `ENCRYPTION_KEY`, paste the output of `openssl rand -hex 32`.
3. Turn on **Protect with Cloudflare Access**, choose **All traffic**, and add the **Cloudflare account** policy.

Then let GitHub reach the webhook. Either run `pnpm setup-worker --no-deploy --worker <name>` in a copy of the repository, or in **Zero Trust → Access controls → Applications** add a self-hosted application for `<your-worker>.workers.dev/webhook` with a **Bypass** policy that includes **Everyone**. The dashboard and setup pages show a warning until this is done.

Finally, [turn on runner updates](#updating). The button leaves workflow files out of your copy, and GitHub stops giving jobs to old runner versions.

#### Other ways to deploy

The project is configured for [`cf`](https://github.com/cloudflare/cf), the Cloudflare CLI, through [`cloudflare.config.ts`](cloudflare.config.ts). `cf` is a dev dependency, so `pnpm cf` runs the pinned version.

To run the Worker under another name, change `name` in `cloudflare.config.ts` before you run the script. A second install in the same account also needs its own container `name`.

If you add a custom domain or route later, run `pnpm setup-worker --no-deploy` again. It opens `/webhook` on custom domains; add routes by hand.

### 2. Create the GitHub App

Open `https://<your-worker>.workers.dev/setup` and sign in through Cloudflare Access. Choose your personal account or an organisation, then confirm on GitHub. The Worker stores the new App's credentials and links you to its install page.

The App is private, so only the account that owns it can install it. It asks for these permissions:

| Installed on | Permissions | Runners registered at |
|---|---|---|
| Organisation | Self-hosted runners: write, Actions: write | Organisation (default runner group) |
| Personal account | Administration: write, Actions: write | Each repository |

Personal accounts need `Administration: write` because that is the only permission that lets an App register repository runners. It also grants access to other repository settings, so install the App only on the repositories that need it.

`Actions: write` lets the dashboard re-run and cancel runs. Untick **Let this dashboard re-run and cancel workflow runs** to ask for `Actions: read` instead. For an App created before this existed, the setup page links to its permissions on GitHub: set **Actions** to **Read and write** and save, then accept the change on the installation.

You can create several Apps from one deployment, for example one for your personal account and one per organisation.

### 3. Install the App and change `runs-on`

Install the App on your repositories or organisation, then change the jobs you want to move:

```yaml
jobs:
  test:
    runs-on: cf-2cpu   # or cf-1cpu, cf-4cpu
```

To switch a repository between Cloudflare and GitHub without editing workflows, use a repository variable:

```yaml
    runs-on: ${{ vars.CI_RUNNER || 'ubuntu-latest' }}
```

[`examples/smoke-test.yml`](examples/smoke-test.yml) checks checkout, `setup-node`, secrets, OIDC, `docker run`, `docker build` and a Postgres service.

## Dashboard

Open `https://<your-worker>.workers.dev/`. Open pages update themselves.

- **Runs** lists your repositories with the state of their latest run, then the workflow runs in progress and finished. A run that is waiting says why, for example because all runners of a size are busy, and when it is tried next. Anything that stops jobs from running is at the top with how to fix it: a job refused because its repository is public, a `runs-on` label that does not exist, a runner version GitHub no longer accepts, or webhooks that did not arrive.
- **A run's page** shows every job with its steps and, once the job has finished, its log. It also shows how long each job waited for a runner and what it cost. You can re-run jobs and cancel runs there if the App has `Actions: write`. Otherwise the buttons open GitHub.
- **Analytics** shows results, job time, waiting time and cost for the last 24 hours, 7 days or 30 days, by repository, size or job.
- **Runners** shows how many runners of each size are in use, and the last 100 containers.
- **Settings** changes the limits listed under [Configuration](#configuration) without a deploy.

GitHub only provides a log after the job has finished. While it runs, the page shows its steps and links to the live output on GitHub. History is kept for 30 days, and logs stay on GitHub.

## For coding agents

[`skills/writing-cf-actions-workflows`](skills/writing-cf-actions-workflows/SKILL.md) is an agent skill that teaches coding agents to write workflows for these runners: the labels, which jobs to leave on GitHub, and the Docker networking rules. To make it available to Claude Code in every project, link it into your skills folder:

```bash
ln -s "$PWD/skills/writing-cf-actions-workflows" ~/.claude/skills/writing-cf-actions-workflows
```

Agents that read the cross-tool `~/.agents/skills/` folder can use the same link there.

## Docker in jobs

Each container runs a Docker daemon, so Docker-based actions, `services:`, `container:` jobs and `docker build` are available. Cloudflare Containers do not allow iptables changes, though, so Docker cannot create working bridge networks. A small wrapper around the `docker` command puts containers on the host network instead. In practice:

- **Services are reachable on `localhost` at their own port.** That is how most workflows already address them. Port remapping (`5433:5432`) has no effect, and two services cannot use the same port.
- **Service hostnames (such as `postgres`) do not resolve inside `container:` jobs.** Use `localhost` there too.
- **`docker build` works with the default builder.** With `docker/setup-buildx-action`, use `driver: docker`. Its default `docker-container` driver runs BuildKit on a bridge network with no internet access.
- **Docker Compose** projects need `network_mode: host` on their services.

Set `CF_DOCKER_HOST_NETWORK=0` in a step's environment to bypass the wrapper.

## Configuration

Set these in `env` in [`cloudflare.config.ts`](cloudflare.config.ts):

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_OWNERS` | empty | Comma-separated GitHub owners allowed to use the runners. Empty allows any account the App is installed on. |
| `ALLOW_PUBLIC_REPOS` | `false` | Allow jobs from public repositories. Read the security notes first. |
| `IDLE_TIMEOUT_MINUTES` | `10` | Stop a runner that has not picked up a job after this long. |
| `MAX_JOB_MINUTES` | `360` | Hard limit on a container's lifetime. |
| `MAX_RUNNERS_PER_SIZE` | `10` | Most containers of each size to run at once. |
| `RUNNER_GROUP_ID` | `1` | Runner group for organisation runners. By default the group only serves private repos. |

The four numbers can also be changed on the dashboard's **Settings** page. A value set there applies within about two minutes, including to running jobs, and wins over this file until you clear it. Deploys do not reset it.

When `MAX_RUNNERS_PER_SIZE` containers of a size are running, or Cloudflare cannot start one, extra jobs wait in GitHub's queue while the backstop retries their launch. Retries back off from 1 minute to 15 minutes and stop after 3 hours, at which point the dashboard lists the job under problems, with a **Try again now** button on its page, and the job stays queued until GitHub's own 24-hour timeout or until you cancel it.

## Security

- Webhooks are verified with the App's secret (HMAC-SHA256). The comparison runs in constant time.
- The dashboard and setup pages need a Cloudflare Access sign-in, and the Worker refuses them when Access is not in front of it. Anyone your Access policy allows can create GitHub Apps and see job history and logs, and re-run and cancel if the App has `Actions: write`. Only `/webhook` skips Access, because GitHub cannot sign in.
- The App's private key and webhook secret are encrypted (AES-GCM) with `ENCRYPTION_KEY` before they are stored. Durable Object storage can be browsed in the Cloudflare dashboard, but Worker secrets cannot.
- Each job gets a fresh container that is thrown away afterwards, so nothing carries over between jobs.
- Jobs run with passwordless `sudo` and access to the Docker daemon, like GitHub-hosted runners. Anyone who can push a workflow to an enabled repository can run arbitrary code in your Cloudflare account and use its egress.

## Updating

- **Runner version.** GitHub stops giving jobs to old runner versions, about 30 days after a newer one comes out. Jobs show a warning with the cut-off date beforehand. Afterwards they stay queued, and the dashboard says that GitHub no longer accepts the runner version. To stay ahead of that:
  - The [`Update runner`](.github/workflows/update-runner.yml) workflow checks every Monday. When there is a new version it builds the image, then opens a pull request, or an issue that links to one if the repository does not let workflows create pull requests. Merge it, then deploy. Installs connected to Workers Builds deploy when you merge.
  - **If you used the Deploy to Cloudflare button,** your copy does not have that workflow, because the button leaves workflow files out. In your copy's README, follow [this link to add it](../../new/main?filename=.github/workflows/update-runner.yml&value=%23%20Proposes%20each%20new%20GitHub%20runner%20version%2C%20because%20GitHub%20stops%20giving%20jobs%20to%20old%20ones.%0Aname%3A%20Update%20runner%0Aon%3A%0A%20%20schedule%3A%0A%20%20%20%20-%20cron%3A%20%2223%206%20%2A%20%2A%201%22%0A%20%20workflow_dispatch%3A%0Aconcurrency%3A%20update-runner%0Apermissions%3A%0A%20%20contents%3A%20write%0A%20%20pull-requests%3A%20write%0A%20%20issues%3A%20write%0Ajobs%3A%0A%20%20update%3A%0A%20%20%20%20runs-on%3A%20ubuntu-latest%0A%20%20%20%20timeout-minutes%3A%2030%0A%20%20%20%20env%3A%0A%20%20%20%20%20%20GITHUB_TOKEN%3A%20%24%7B%7B%20github.token%20%7D%7D%0A%20%20%20%20steps%3A%0A%20%20%20%20%20%20-%20uses%3A%20actions%2Fcheckout%403d3c42e5aac5ba805825da76410c181273ba90b1%20%23%20v7.0.1%0A%20%20%20%20%20%20-%20id%3A%20update%0A%20%20%20%20%20%20%20%20run%3A%20node%20scripts%2Fupdate-runner.mjs%0A%20%20%20%20%20%20-%20if%3A%20steps.update.outputs.version%0A%20%20%20%20%20%20%20%20run%3A%20docker%20build%20--platform%20linux%2Famd64%20container%0A%20%20%20%20%20%20-%20run%3A%20bash%20scripts%2Fpropose-runner-update.sh%0A%20%20%20%20%20%20%20%20env%3A%0A%20%20%20%20%20%20%20%20%20%20VERSION%3A%20%24%7B%7B%20steps.update.outputs.version%20%7D%7D%0A%20%20%20%20%20%20%20%20%20%20BASE%3A%20%24%7B%7B%20github.event.repository.default_branch%20%7D%7D%0A) and commit the file.
  - If you deploy from a clone, pull the latest changes, or run `pnpm update-runner`, and then `pnpm cf deploy`.
  - GitHub turns off scheduled workflows in forks, and in public repositories with no activity for 60 days. You can turn them back on from the Actions tab.
- **Deploys and running jobs.** A deploy does not touch running containers. Each job finishes on the image it started with, and new jobs use the new image.
- **Upgrading from a version with `ADMIN_TOKEN`.** Cloudflare Access replaces it, so run `pnpm setup-worker` instead of `pnpm cf deploy` for that upgrade. Afterwards you can remove the old secret with `pnpm cf workers secrets delete ADMIN_TOKEN --worker <name>`.
- **Upgrading from a version with `Runner1Cpu`, `Runner2Cpu` and `Runner4Cpu`.** Those classes are replaced by `JobRunner`, and the deploy deletes them **along with any job still running in them**, so deploy when no jobs are running. The GitHub App, its installations and the job history are kept. Afterwards, list the old container applications with `pnpm cf containers applications list` and delete `cf-actions-runner1cpu`, `cf-actions-runner2cpu` and `cf-actions-runner4cpu` with `pnpm cf containers applications delete <id>`.

## Tested on Cloudflare

Checked against a live deployment on 12 October 2026, with workflows kept in a separate trials repository so they can be re-run after changes:

- **Docker networking.** Services answer on `localhost`, `docker run` and `docker build` reach the internet, a `container:` job reaches a service on `localhost`, buildx works with `driver: docker`, and Docker Compose works with `network_mode: host`. Service hostnames do not resolve, as described in [Docker in jobs](#docker-in-jobs).
- **JIT labels.** A live runner is registered with `self-hosted`, `Linux`, `X64` and its size label, so jobs that list any of those alongside the size label match.
- **Deleting a busy runner.** GitHub refuses with `422` and "Runner … is currently running a job and cannot be deleted", and the job carries on. The idle check relies on this, and treats other 422s (validation errors, rate limiting) as "cannot tell, try again".
- **Environment approvals.** GitHub sends `queued`, then `waiting`, then `queued` again on approval, all for the same job ID. See [Jobs that wait for an environment approval](#jobs-that-wait-for-an-environment-approval).
- **Isolation.** Files and Docker images left by one job were not visible to the next, and each job ran under its own kernel boot.

Checked again on 1 January 2027 after the move to `JobRunner` and Cloudflare Access, on an install made with the Deploy to Cloudflare button: the smoke test and the Docker cases pass, all three sizes run jobs, jobs over `MAX_RUNNERS_PER_SIZE` wait and then run, and a deploy leaves a running job alone.

## Known unknowns

- **Jobs that are stopped part-way.** A job that passes `MAX_JOB_MINUTES` did not end when its container was asked to stop, so the container was destroyed 5 minutes later. With checks every 2 minutes, that can be up to 7 minutes after the limit. GitHub still showed the job as in progress just afterwards.
- **Relaunch after a late approval, end to end.** The relaunch logic is unit tested and follows the webhook order observed above, but required reviewers need a paid GitHub plan on private repositories, so it has not yet run on a real approval-gated job.

## Development

`pnpm test` runs two Vitest projects. The `unit` project tests the pure logic and the docker wrapper in Node. The `workers` project tests the ledger and App registry Durable Objects against real SQLite in the Workers runtime. Its bindings are set in `vitest.config.ts`. `pnpm typecheck` regenerates the Worker types with `cf workers types` first.

```bash
pnpm test
```

```bash
pnpm typecheck
```

```bash
docker build --platform linux/amd64 -t cf-actions-runner:dev container
```

The design and the reasoning behind it are in [`docs/superpowers/specs/2026-10-11-cf-actions-design.md`](docs/superpowers/specs/2026-10-11-cf-actions-design.md).
