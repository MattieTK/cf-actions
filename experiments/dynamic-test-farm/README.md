# Experiment: running tests in Dynamic Workers

**Question.** A cf-actions job runs its tests inside one container with 1, 2 or 4 vCPUs, so a test suite is only as parallel as that machine. Cloudflare [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/) start an isolate from code supplied at run time in a few milliseconds. Could a job hand each test file to its own isolate and run the whole suite at once?

**Answer.** Yes, for tests that can run in the Workers runtime. Measured on Cloudflare on 8 December 2026, 96 test files that take 87 seconds with Vitest on 2 cores finished in under 2 seconds. A real suite (Hono's) ran 80% of its files unmodified. The limits are which tests can run in an isolate, and a per-isolate fee that makes one isolate per file cost far more than the container it replaces.

This folder is a working prototype and the measurements. It is not wired into cf-actions.

## Results

### Synthetic suites: 96 files, 384 tests

Each CPU file does a fixed amount of arithmetic (0.85 s on an Apple-silicon core, about 1.2 s in a Cloudflare isolate). Each I/O file waits one second on timers, like tests that wait on a mocked service.

| Where the tests ran | CPU suite | I/O suite |
|---|---|---|
| Vitest, 2 cores | 86.9 s | 105.7 s |
| Vitest, 2 cores, `--maxWorkers=2` | 44.5 s | not run |
| Vitest, 4 cores | 30.2 s | 35.2 s |
| **Farm, one isolate per file** | **1.7 s** | **1.2 s** |

Vitest uses one fewer worker than there are cores by default, which is why 2 cores is so much slower than 4. The baselines ran in a container pinned to that many cores on an Apple-silicon Mac, not on a cf-actions runner, so they flatter the container: the same arithmetic took about 1.4 times as long in a Cloudflare isolate as on the Mac.

The farm's time is that of its slowest file. It did not grow with the number of files:

| CPU files | 8 | 32 | 96 |
|---|---|---|---|
| Farm, end to end | 2.3 s | 2.2 s | 1.7 s |

A second run of the 96-file case took 1.8 s. All times include bundling (about 20 ms) and the upload.

### A real suite: Hono

[Hono](https://github.com/honojs/hono) at commit `f2d1868` (5.0.0) has 109 test files with 5,290 tests. Its test files ran unmodified.

- **87 of 109 files (80%) passed in full.** Those 87 files gave exactly Vitest's result: 4,136 passed and 78 skipped.
- **Those 87 files took 4.9 s on the farm**, against 14.9 s with Vitest on 2 cores and 5.5 s on 4 cores. One file waits 4.2 s on real timers, and the farm cannot finish before its slowest file.

Why the other 22 files failed:

| Files | Reason | Fixable in the harness |
|---|---|---|
| 11 | They use jsdom, which needs Node's `vm` contexts | No |
| 3 | They use `msw/node`, which needs Node's HTTP parser | No |
| 1 (258 tests) | The code under test builds functions from strings, which Workers forbid | No |
| 2 | `vi.resetModules()` and `vi.useFakeTimers()` | Yes |
| 5 | They depend on Node behaviour: the runtime's name, `fetch` options, redefining a module export, running esbuild | No |

### This repository

9 of the 11 unit test files (95 tests) ran, in 0.5 s on the farm. Vitest runs them in about a second locally. The other two need a file system and child processes. A suite this small gains nothing.

## What Cloudflare does

Observed on the deployed farm:

- **Dynamic Workers run in parallel on separate threads**, even when one isolate loads them all. 96 concurrent requests reached 9 to 12 isolates of the farm Worker and still ran 96 CPU-bound shards in the time of one.
- **A Worker request may have 4 Dynamic Workers in flight.** The fifth fails with "Dynamic worker concurrency limit exceeded: each request may have up to 4 concurrent dynamic worker invocations". Fan-out therefore needs one request per shard, or Durable Objects.
- **Fan-out through Durable Objects works too**, with one object per shard. It is a little slower with one request per shard (2.1 s for 96 CPU files) and slower again when a single request fans out to all 96 (4.6 s).
- **A shard runs once per isolate.** Test files register their tests when they are imported, and a module is evaluated once. Running again needs a new Dynamic Worker ID. A request to an isolate that has already run returns the first results, which the prototype exposes as `--reuse`.
- **The clock stands still during CPU work**, as in any Worker. The farm times each shard from outside. Per-test durations for CPU-bound tests read as zero.
- **Grouping files into fewer shards costs time quickly.** 96 CPU files took 3.2 s in 48 shards, 6.1 s in 24 and 21.3 s in 12.

## Cost

[Dynamic Workers pricing](https://developers.cloudflare.com/dynamic-workers/pricing/): $0.002 for each unique Dynamic Worker per day after the first 1,000 a month, plus the usual $0.02 per million CPU milliseconds and $0.30 per million requests. A shard is a new unique Dynamic Worker on every run.

For the 96-file CPU suite, per run:

| Where | Test time | Cost of the test step |
|---|---|---|
| `cf-2cpu` container, Vitest default | 87 s | about $0.004 |
| GitHub-hosted 2-core | 87 s, billed as 2 minutes | $0.012 |
| Farm, 96 shards | 1.7 s | about $0.19 |
| Farm, 24 shards | 6.1 s | about $0.05 |
| Farm, 12 shards | 21.3 s | about $0.03 |

The CPU itself costs the same in an isolate as in a container, about $0.002 here. Nearly all of the farm's cost is the per-Worker fee. The container figures use this project's container rates and the Mac timings, so real ones would be somewhat higher. The 1,000 included Dynamic Workers cover about ten 96-shard runs a month.

So this buys time with money. At 20 runs a working day it is roughly $85 a month for this suite at one isolate per file, against about $2 in containers.

## What could be delivered

A test step for cf-actions jobs that sends runtime-agnostic unit tests to isolates and leaves the rest where they are:

1. **The farm in the cf-actions Worker.** One more binding (`worker_loaders`). It would accept a job's GitHub OIDC token instead of a shared secret, and apply the existing owner and private-repository rules.
2. **A step that bundles, sends and reports**, running on `cf-1cpu` because the runner only bundles and waits.
3. **Tests that cannot run in an isolate stay in the container**, chosen by a glob, and run with Vitest at the same time.
4. **A shard count setting**, because it sets both the time and the bill.

Better still would be a Vitest pool, so that Vitest keeps its configuration, transforms, module mocking, reporters and coverage, and only execution moves. The prototype instead bundles with esbuild and reimplements the edges of the `vitest` module, which is where its gaps come from.

It helps when the test step is long and most of it can run in Workers. It does not shorten checkout or dependency installation, which the job still needs in order to bundle. By that arithmetic, a job with 30 seconds of set-up and 90 seconds of tests would take about 35 seconds.

### Not yet known

- **How it behaves above 96 shards.** Nothing was throttled at 96.
- **Large bundles.** Hono's jsdom tests produced bundles of several megabytes each, 74 MB for the suite, and the upload dominated that run.
- **Memory.** Each isolate has 128 MB. No test here came near it.
- **Coverage, module mocking and snapshots**, none of which the prototype supports.
- **Other runners.** Only Vitest-style tests were tried.

## How it works

```
cli/run.mjs ──esbuild──▶ one ES module per shard (tests + the code they import)
     │
     └─POST /run, one request per shard──▶ farm Worker ──env.LOADER.get(id, code)──▶ Dynamic Worker
                                                                                      harness.js: Vitest's runner,
                                                                                      expect and spies
```

- [`src/isolate/`](src/isolate/) runs inside each Dynamic Worker. It is built from `@vitest/runner`, `@vitest/expect` and `@vitest/spy`, the packages Vitest itself uses, so `describe`, hooks, matchers and `vi.fn` behave the same. It is bundled once into the farm (214 KiB) and given to every shard as `harness.js`.
- [`cli/bundle.mjs`](cli/bundle.mjs) bundles each shard with `vitest` aliased to that harness, so a shard carries only test code. This repository's shards are 9 to 18 KB.
- [`src/farm.ts`](src/farm.ts) checks a bearer token, loads each shard with no network access (`globalOutbound: null`) and returns its results.

## Run it

The farm runs any code it is sent, so it only answers requests that carry its token.

```bash
pnpm install
```

```bash
node cli/build-harness.mjs
```

Locally:

```bash
printf 'FARM_TOKEN=%s\n' "$(openssl rand -hex 24)" > .dev.vars
```

```bash
pnpm cf dev
```

```bash
node cli/run.mjs --token-file .dev.vars --via worker --transport run --root ../.. "test/*.test.ts"
```

Local `workerd` runs every isolate on one thread, so CPU-bound shards do not run in parallel there. Only a deployed farm shows the speed-up.

On Cloudflare, which needs the Workers Paid plan:

```bash
openssl rand -hex 32 > .farm-token
```

```bash
printf 'FARM_TOKEN=%s\n' "$(cat .farm-token)" > .farm-secrets && pnpm cf deploy --secrets-file .farm-secrets && rm .farm-secrets
```

```bash
node cli/run.mjs --url https://cf-actions-test-farm-experiment.<your-subdomain>.workers.dev --token-file .farm-token --via worker --transport run --root ../.. "test/*.test.ts"
```

To repeat the measurements, generate the suites (this takes over a minute, because it computes each test's expected value), then run the benchmark and the baselines:

```bash
node bench/gen.mjs bench/suites/cpu cpu 96 && node bench/gen.mjs bench/suites/io io 96
```

```bash
node bench/bench.mjs --url https://cf-actions-test-farm-experiment.<your-subdomain>.workers.dev
```

```bash
bench/baseline.sh cpu 2
```

Each benchmark run creates a few hundred Dynamic Workers. The runs recorded here created about 1,200 in total. Delete the Worker afterwards with `pnpm cf workers delete cf-actions-test-farm-experiment`.

Useful options of `cli/run.mjs`: `--shards <n>` groups files into that many shards, `--via do` fans out through Durable Objects, `--transport batch` sends every shard in one request, `--globals` matches Vitest's `globals: true`, `--jsx-import-source <path>` sets the JSX runtime, and `--reuse` accepts results from an isolate that already ran an identical bundle.

The raw numbers are in [`results/`](results/).
