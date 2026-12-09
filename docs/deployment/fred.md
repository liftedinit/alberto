# Deploying Alberto on Manifest Network

Alberto's staging build runs as a container on a Manifest Network lease, on a
provider that runs [Fred](https://github.com/manifest-network/fred). Every push
to `main` updates it. Production is not on a lease yet; see
[Not done yet](#not-done-yet).

| | Staging | Production |
|---|---|---|
| Chain | Manifest testnet | Manifest mainnet (planned) |
| Lease service name | `alberto-staging` | `alberto` |
| Image | `ghcr.io/liftedinit/alberto-staging` | `ghcr.io/liftedinit/alberto` |
| Build | `npm run build:staging` | `npm run build:prod` |
| GitHub environment | `staging` (branch `main` only) | `production` (release tags, approval required) |
| Trigger | push to `main` | planned: release tag |

## What a push to `main` does

All of it is in `.github/workflows/ci.yml`.

1. **Test** and **Build** run as before. Build produces the staging and prod
   bundles.
2. **Image** puts each bundle in an Nginx image (`deploy/Containerfile`), adds
   `/release.json` with the release ID, runs the image the way a provider does
   (read-only root filesystem, no capabilities) and checks it with
   `deploy/lease/smoke.ts`. Pull requests stop here. On `main` both images are
   pushed to GHCR and referenced by digest from then on.
3. **Deploy staging lease** runs `deploy/lease/lease.ts deploy` in the
   `staging` environment, which holds the wallet. It:
   - tops up the lease credit from the testnet faucet (see [Credit](#credit));
   - finds the wallet's lease by its service name, and creates one if there is
     none;
   - otherwise sends the new image to the provider, after checking that the
     lease runs an image from this deployment's repository;
   - waits until the provider reports the new release active and running that
     exact digest, then checks the public URL: `/healthz`, the app shell, its
     entry script, the security headers and `/release.json`;
   - puts the previous release back if any of that fails.

A run never replaces a release made by a newer run: release IDs are
`<commit>-<run id>-<attempt>` and an older run stops with the outcome
`superseded`.

The lease URL is in the run summary and on the `staging` environment page. It
looks like `alberto-staging-<hash>.<provider>.testnet.manifest0.net`. The hash
comes from the lease's UUID, so **a new lease has a new URL**.

## One-time setup

1. Create a wallet for the deployment and store its mnemonic as the secret
   `MANIFEST_MNEMONIC` on the `staging` environment. Nothing else may hold it:
   not a repository secret, not the `production` environment.
2. Give the wallet testnet MFX for fees and PWR for credit. The first deploy
   moves the PWR it needs into the credit account by itself.
3. Merge to `main` once with the deploy switch off. This publishes the two
   images.
4. Make both GHCR packages public (github.com/orgs/liftedinit/packages, then
   the package, Package settings, Change visibility). Providers pull without
   credentials, and the deploy job stops if it cannot do the same.
5. Set the repository variable `STAGING_DEPLOY_ENABLED` to `true`. The next push
   to `main`, or a re-run of the last one, creates the lease.

### Settings

| Name | Where | Meaning |
|---|---|---|
| `MANIFEST_MNEMONIC` | secret, `staging` environment | The deployment wallet. Required. |
| `STAGING_DEPLOY_ENABLED` | repository variable | `true` turns on the deploy job and the daily top-up. Anything else: images are still built and published, nothing touches the lease. |
| `MANIFEST_LEASE_UUID` | variable, `staging` environment | Optional. Pins the lease to update. With it set, a missing lease is an error and none is created. |
| `MANIFEST_SKU` | variable, `staging` environment | Optional. SKU for a new lease. Default `docker-micro`. It does not change an existing lease. |

## Operations

The **Staging lease** workflow (`.github/workflows/staging-lease.yml`) runs one
command against the lease. Start it from the Actions tab, on `main`.

| Command | Use |
|---|---|
| `plan` | Report the wallet, its credit and what a deploy would do. Sends no transaction. |
| `topup` | Ask the faucet for tokens and move the wallet's PWR into credit. Also runs daily. |
| `resume` | Finish a lease creation that stopped after the chain transaction but before the provider got the manifest. Give the lease UUID, image and release ID from the failed run. |

To run the script from a checkout, for a `plan` for example:

```sh
cd deploy/lease
bun install --frozen-lockfile --ignore-scripts
MANIFEST_MNEMONIC=... ALBERTO_DEPLOYMENT=staging MANIFEST_NETWORK=testnet bun run lease.ts plan
```

To go back to an earlier build, revert the commit on `main`. Deploys only move
forward: there is no command that puts an older image on the lease.

If a run ends with a summary marked **CRITICAL**, the script stopped without
knowing what the lease runs. Run `plan` before anything else.

If the lease is gone (closed for lack of credit, or closed by hand), fund the
credit account and re-run the **Deploy staging lease** job of the last run on
`main`: it creates a new lease, with a new URL.

## Credit

A lease is paid from the wallet's credit account, by the second. When the
credit runs out the provider closes the lease.

Measured on testnet on 2026-12-09:

| | |
|---|---|
| `docker-micro` | 1.8 PWR per hour, 43.2 PWR per day |
| Faucet | 10 PWR and 10 MFX per address, once every 24 hours |
| Most the top-up can collect | 20 PWR per day: 10 to the wallet, 10 to the credit address |

So **the faucet alone does not keep a `docker-micro` lease alive**. The top-up
slows the drain; it does not stop it. Staging needs a larger deposit from time
to time, or a cheaper SKU. To deposit, send PWR to the deployment wallet: the
next top-up moves it into credit. Every deploy and top-up reports the remaining
runway and warns under 14 days.

The top-up runs before each deploy and once a day. It asks the faucet for MFX
and PWR for the wallet and PWR for the credit address, then moves all PWR in the
wallet into credit. A refusal by the faucet is written to the run summary and
does not fail the run. It only exists on testnet; `topup` refuses on mainnet.

## Files

| | |
|---|---|
| `deploy/Containerfile`, `deploy/nginx/` | The image: unprivileged Nginx on port 8080 serving `build/`. |
| `deploy/lease/lease.ts` | The `deploy`, `plan`, `resume` and `topup` commands. |
| `deploy/lease/smoke.ts` | The checks run on the image in CI and on the lease after a deploy. |
| `deploy/lease/lease.test.ts` | Tests of the flows against a fake chain and provider: `bun test`. |

## Not done yet

- **A stable hostname.** The lease serves on its generated hostname only. The
  app's default network endpoints are the relative paths `/api` and
  `/api/legacy`, which the lease does not serve, and wallets and the Web3Auth
  allowlist are tied to the hostname. The plan is a Cloudflare Worker on
  `qa.liftedinit.tech` that fetches from the lease and leaves `/api` on the
  current servers. Until then the lease proves the build and deploy path; it is
  not a replacement for `qa.liftedinit.tech`.
- **Production.** A mainnet lease updated on release tags, from the
  `production` environment, with its own wallet.
