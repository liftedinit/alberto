// Creates, updates and tops up an Alberto lease on Manifest Network. Ported from the lease script
// of exurgy-austin-demo, which follows manifest-monitor's release script; see docs/deployment/fred.md.
//
//   bun run lease.ts deploy   create the lease if absent, else update it; verify; roll back on failure
//   bun run lease.ts plan     report what deploy would do; reads only, broadcasts nothing
//   bun run lease.ts resume   re-upload the manifest of a lease whose creation was interrupted
//   bun run lease.ts topup    move the wallet's spare PWR into lease credit
//
// Environment (the workflows set these; see docs/deployment/fred.md):
//   MANIFEST_MNEMONIC            deployment wallet (secret). Required. Must be the key of the address in DEPLOYMENTS.
//   ALBERTO_DEPLOYMENT           staging or production: selects the lease's service name and image repository.
//   MANIFEST_NETWORK             testnet or mainnet: the chain the lease lives on.
//   MANIFEST_IMAGE               <image repository>@sha256:<64 hex>. Required for deploy and resume.
//   MANIFEST_RELEASE_ID          <commit>-<run id>-<attempt>, stored as a container label. Required for deploy and resume.
//   MANIFEST_LEASE_UUID          optional: pin the lease to update (never creates one). Required for resume.
//                                The workflows take it from the repository variable STAGING_LEASE_UUID
//                                or PRODUCTION_LEASE_UUID.
//   MANIFEST_SKU                 SKU name for a new lease; default docker-micro on testnet, docker-nano on mainnet.
//   MANIFEST_FRED_COMPATIBILITY  provider protocol, pr240 (default: every provider runs Fred v0.14) or v0.13.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import {
	ManifestMCPError,
	ManifestMCPErrorCode,
	MnemonicWalletProvider,
	createConfig,
	isNotFoundError,
	parseLeaseUuid,
	sanitizeForLogging,
	type BrandedLease,
	type BuildManifestOptions,
	type ConnectionDetails,
	type FredClient,
	type FredCompatibility,
	type FredLeaseRelease
} from '@manifest-network/manifest-sdk';
import {
	LeaseState,
	buildManifest,
	buildStackManifest,
	getLeaseReleases,
	leaseStateToJSON,
	resolveProviderUrl,
	uploadLeaseData,
	validateManifest
} from '@manifest-network/manifest-sdk/deploy';
import { createFredClientNode } from '@manifest-network/manifest-sdk/node';
import { creditSnapshot } from './credit';
import { smoke, type SmokeOptions } from './smoke';

export const PWR_DENOM = 'factory/manifest1afk9zr2hn2jsac63h4hm60vl9z3e5u69gndzf7c99cqge3vzwjzsfmy9qj/upwr';
// Credit is funded by sending PWR to the deployment wallet: every deploy, and the topup command,
// move what the wallet can spare into its credit account.
export const NETWORKS = {
	testnet: {
		chainId: 'manifest-ledger-testnet',
		rpcUrl: 'https://nodes.liftedinit.tech/manifest/testnet/rpc',
		restUrl: 'https://nodes.liftedinit.tech/manifest/testnet/api',
		gasPrice: '1.1umfx',
		sku: 'docker-micro',
		// Fees are paid in MFX here, so all of the wallet's PWR can become credit.
		feeReserve: 0n
	},
	mainnet: {
		chainId: 'manifest-ledger-mainnet',
		rpcUrl: 'https://nodes.manifest.network/manifest/rpc',
		restUrl: 'https://nodes.manifest.network/manifest/api',
		gasPrice: `0.5${PWR_DENOM}`,
		sku: 'docker-nano',
		// Fees are paid in PWR here, about 0.1 PWR per transaction: 1 PWR stays in the wallet for them.
		feeReserve: 1_000_000n
	}
} as const;
export type Network = keyof typeof NETWORKS;

/**
 * One lease per deployment. The service name identifies the lease on chain; the image repository
 * guards it. pinVariable is the repository variable that pins the lease, named in messages.
 *
 * wallet is the address MANIFEST_MNEMONIC must be the key of. It is written here, where a change
 * needs a code owner's review, because the mnemonic and the lease pin are replaced without one: the
 * pin by anyone with write access, the mnemonic by whoever may manage the environment. A deploy
 * only touches leases of the wallet it signs with, so with another wallet's key and lease it would
 * move the public hostname to that wallet's lease (docs/deployment/fred.md, The wallet address).
 * Staging and production share one wallet today; each has its own entry, so one can move alone.
 */
export const DEPLOYMENTS = {
	staging: { service: 'alberto-staging', repository: 'ghcr.io/liftedinit/alberto-staging', env: 'staging', pinVariable: 'STAGING_LEASE_UUID', wallet: 'manifest1utl58m8rwhf40mlfedeeavn9xmem9xltkaxt3h' },
	production: { service: 'alberto', repository: 'ghcr.io/liftedinit/alberto', env: 'prod', pinVariable: 'PRODUCTION_LEASE_UUID', wallet: 'manifest1utl58m8rwhf40mlfedeeavn9xmem9xltkaxt3h' }
} as const;
export type Deployment = keyof typeof DEPLOYMENTS;

/** Throws unless the key in MANIFEST_MNEMONIC is the key of the deployment's wallet. */
export function checkWallet(deployment: Deployment, address: string): void {
	const { wallet } = DEPLOYMENTS[deployment];
	if (address !== wallet) {
		throw new Error(`MANIFEST_MNEMONIC is the key of ${address}, but the ${deployment} deployment's wallet is ${wallet}. Nothing was changed. If the secret was replaced by mistake, store the right mnemonic again; to move the deployment to another wallet, change the address in deploy/lease/lease.ts (docs/deployment/fred.md, The wallet address)`);
	}
}

const PORT = '8080/tcp';
export const RELEASE_LABEL = 'org.liftedinit.alberto.release';
const RUNWAY_WARNING_DAYS = 14;
/** Smallest amount worth a credit-funding transaction when sweeping the wallet. */
const MIN_SWEEP = 1_000_000n;

// ---- small helpers -------------------------------------------------------------------------

/** One line, no control characters: provider and chain errors are untrusted text. */
function oneLine(value: unknown): string {
	return String(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
}

function log(message: string): void {
	console.log(`[lease] ${oneLine(message)}`);
}

function warn(message: string): void {
	console.log(`::warning title=Alberto lease::${oneLine(message).replaceAll('%', '%25')}`);
}

function setting(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

function required(name: string): string {
	const value = setting(name);
	if (!value) throw new Error(`${name} is required`);
	return value;
}

async function output(name: string, value: string): Promise<void> {
	const file = process.env.GITHUB_OUTPUT;
	if (file) await appendFile(file, `${name}=${oneLine(value)}\n`);
}

async function summary(...lines: string[]): Promise<void> {
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) await appendFile(file, `${lines.map(oneLine).join('\n')}\n`);
}

function errorText(error: unknown, depth = 0): string {
	const message = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error && error.cause !== undefined && depth < 3 ? ` (cause: ${errorText(error.cause, depth + 1)})` : '';
	return oneLine(sanitizeForLogging(message)) + cause;
}

function pwr(upwr: bigint): string {
	return `${(Number(upwr) / 1e6).toFixed(4)} PWR`;
}

// ---- settings and client -------------------------------------------------------------------

export type Settings = Readonly<{
	deployment: Deployment;
	network: Network;
	/** On-chain service name of the lease this deployment owns. */
	service: string;
	/** Image repository the lease must run; a lease running anything else is never touched. */
	repository: string;
	/** Build mode the image must report in /release.json (staging or prod). */
	env: string;
	image?: string;
	release?: string;
	pinnedLease?: string;
	sku: string;
	compatibility?: FredCompatibility;
}>;
type Command = 'deploy' | 'plan' | 'resume' | 'topup';

function choice<T extends string>(name: string, options: readonly T[]): T {
	const value = required(name);
	if (!(options as readonly string[]).includes(value)) throw new Error(`${name} must be one of: ${options.join(', ')}`);
	return value as T;
}

function readSettings(command: Command): Settings {
	const deployment = choice('ALBERTO_DEPLOYMENT', Object.keys(DEPLOYMENTS) as Deployment[]);
	const network = choice('MANIFEST_NETWORK', Object.keys(NETWORKS) as Network[]);
	const { service, repository, env } = DEPLOYMENTS[deployment];
	const needsImage = command === 'deploy' || command === 'resume';
	const image = needsImage ? required('MANIFEST_IMAGE') : setting('MANIFEST_IMAGE');
	if (image !== undefined && !new RegExp(`^${repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@sha256:[0-9a-f]{64}$`).test(image)) {
		throw new Error(`MANIFEST_IMAGE must be ${repository}@sha256:<64 hex digits>; a tag is not enough, providers pin image content per manifest`);
	}
	const release = needsImage ? required('MANIFEST_RELEASE_ID') : setting('MANIFEST_RELEASE_ID');
	if (release !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(release)) {
		throw new Error('MANIFEST_RELEASE_ID must be 1-63 characters: letters, digits, dot, underscore or hyphen');
	}
	// Every Manifest provider runs Fred v0.14, which SDK 0.25 still calls the opt-in pr240 mode.
	const compatibility = setting('MANIFEST_FRED_COMPATIBILITY') ?? 'pr240';
	if (compatibility !== 'v0.13' && compatibility !== 'pr240') {
		throw new Error('MANIFEST_FRED_COMPATIBILITY must be v0.13 or pr240');
	}
	return {
		deployment,
		network,
		service,
		repository,
		env,
		image,
		release,
		pinnedLease: setting('MANIFEST_LEASE_UUID'),
		sku: setting('MANIFEST_SKU') ?? NETWORKS[network].sku,
		compatibility
	};
}

async function connect(settings: Settings): Promise<{ client: FredClient; close: () => Promise<void> }> {
	const { chainId, rpcUrl, restUrl, gasPrice } = NETWORKS[settings.network];
	const config = createConfig({ chainId, rpcUrl, restUrl, gasPrice, addressPrefix: 'manifest', gasMultiplier: 1.5 });
	const wallet = new MnemonicWalletProvider(config, required('MANIFEST_MNEMONIC'));
	try {
		const client = await createFredClientNode({
			config,
			walletProvider: wallet,
			fredCompatibility: settings.compatibility
		});
		return {
			client,
			close: async () => {
				client.dispose();
				await wallet.disconnect();
			}
		};
	} catch (error) {
		await wallet.disconnect();
		throw error;
	}
}

// ---- finding the lease ---------------------------------------------------------------------

function stateName(state: LeaseState): string {
	return leaseStateToJSON(state).replace('LEASE_STATE_', '').toLowerCase();
}

/** Fetch all pages: the wallet may hold other leases. */
async function tenantLeases(client: FredClient, address: string, stateFilter: LeaseState): Promise<BrandedLease[]> {
	const leases: BrandedLease[] = [];
	for (let offset = 0n; ; ) {
		const page = await client.getLeasesByTenant({ tenant: address, stateFilter, limit: 50n, offset });
		leases.push(...page.leases);
		if (page.leases.length === 0) return leases;
		offset += BigInt(page.leases.length);
		if (offset >= page.total) return leases;
	}
}

/** Select only this deployment's on-chain service name; the image is checked again before updating. */
export async function findLease(client: FredClient, address: string, service: string, pinned?: string): Promise<BrandedLease | undefined> {
	if (pinned) {
		const lease = await client.getLease(parseLeaseUuid(pinned));
		if (!lease) throw new Error(`the pinned lease ${pinned} is not a lease on this network`);
		if (lease.tenant !== address) throw new Error(`lease ${pinned} belongs to ${lease.tenant}, not to the deployment wallet ${address}`);
		if (lease.state !== LeaseState.LEASE_STATE_ACTIVE) {
			throw new Error(`the pinned lease ${pinned} is ${stateName(lease.state)}; clear the lease pin to let the workflow create a new lease (docs/deployment/fred.md, Operations)`);
		}
		return lease;
	}
	const query = async (state: LeaseState) => (await tenantLeases(client, address, state))
		.filter((lease) => lease.items.some((item) => item.serviceName === service));
	const [active, pending] = await Promise.all([query(LeaseState.LEASE_STATE_ACTIVE), query(LeaseState.LEASE_STATE_PENDING)]);
	if (pending.length > 0) {
		throw new Error(`${service} has a pending lease (${pending.map((l) => l.uuid).join(', ')}). Wait for activation or expiry; refusing to create another`);
	}
	if (active.length > 1) {
		throw new Error(`${service} has ${active.length} active leases (${active.map((l) => l.uuid).join(', ')}); pin the one to update (docs/deployment/fred.md, Settings)`);
	}
	return active[0];
}

// ---- manifests and Fred releases -----------------------------------------------------------

type Shape = { kind: 'stack'; service: string } | { kind: 'flat' };

function decodeManifest(release: FredLeaseRelease): Record<string, unknown> | undefined {
	if (!release.manifest) return undefined;
	const parsed: unknown = JSON.parse(Buffer.from(release.manifest, 'base64').toString('utf8'));
	return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}

function services(manifest: Record<string, unknown>): Record<string, Record<string, unknown>> | undefined {
	const value = manifest.services;
	return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, Record<string, unknown>>) : undefined;
}

/**
 * Keep the shape the lease was created with: Fred matches stack services to the lease's items, and
 * an item without a service name takes a flat manifest (a lease made by hand with deploy_app).
 */
export function shapeOf(lease: BrandedLease): Shape {
	if (lease.items.length !== 1) throw new Error(`lease ${lease.uuid} has ${lease.items.length} items; this script manages a single service`);
	const name = lease.items[0].serviceName;
	return name ? { kind: 'stack', service: name } : { kind: 'flat' };
}

function imagesOf(manifest: Record<string, unknown>): string[] {
	const stack = services(manifest);
	const entries = stack ? Object.values(stack) : [manifest];
	return entries.map((service) => String(service.image ?? ''));
}

function labelOf(manifest: Record<string, unknown>): string | undefined {
	const stack = services(manifest);
	const service = stack ? Object.values(stack)[0] : manifest;
	const labels = service?.labels as Record<string, unknown> | undefined;
	const value = labels?.[RELEASE_LABEL];
	return typeof value === 'string' ? value : undefined;
}

export function isOurs(image: string, repository: string): boolean {
	return image.startsWith(`${repository}@`) || image.startsWith(`${repository}:`) || image === repository;
}

/** Nginx listens on 8080 and answers /healthz; the same service definition as manifest-monitor's. */
export function serviceConfig(image: string, release: string): BuildManifestOptions {
	return {
		image,
		ports: { [PORT]: {} },
		labels: { [RELEASE_LABEL]: release },
		health_check: {
			test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz'],
			interval: '30s',
			timeout: '5s',
			retries: 3,
			start_period: '10s'
		},
		stop_grace_period: '20s'
	};
}

export function desiredManifest(shape: Shape, image: string, release: string): Record<string, unknown> {
	const service = serviceConfig(image, release);
	const manifest = shape.kind === 'stack' ? buildStackManifest({ services: { [shape.service]: service } }) : buildManifest(service);
	const validation = validateManifest(manifest);
	if (!validation.valid) throw new Error(`generated manifest is invalid: ${validation.errors.join('; ')}`);
	return manifest;
}

function canonical(value: unknown): string {
	const sort = (v: unknown): unknown =>
		Array.isArray(v)
			? v.map(sort)
			: v !== null && typeof v === 'object'
				? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)]))
				: v;
	return JSON.stringify(sort(value));
}

/**
 * Release IDs end in <run id>-<attempt>. True when the lease already runs a newer workflow run, so a
 * re-run of an old run never moves the lease backwards (manifest-monitor's isSupersededRelease).
 */
export function superseded(deployed: string | undefined, candidate: string): boolean {
	const order = (id: string | undefined) => {
		const match = id ? /-(\d{1,15})-(\d{1,15})$/.exec(id) : null;
		return match ? { run: Number(match[1]), attempt: Number(match[2]) } : undefined;
	};
	const a = order(deployed);
	const b = order(candidate);
	if (!a || !b) return false;
	return a.run === b.run ? a.attempt > b.attempt : a.run > b.run;
}

type LeaseHandle = Readonly<{
	client: FredClient;
	address: string;
	lease: BrandedLease;
	providerUrl: string;
	/** Deployment name for messages, and the build mode its image must report. */
	deployment: Deployment;
	env: string;
}>;

/** What the public URL must serve: this deployment's build mode and, when known, the exact release. */
function checks(handle: Pick<LeaseHandle, 'env'>, release: string | undefined, extra: SmokeOptions = {}): SmokeOptions {
	return { log, expectedEnv: handle.env, expectedRelease: release, ...extra };
}

async function releases(handle: LeaseHandle): Promise<FredLeaseRelease[]> {
	// A fresh ADR-036 token per request: the provider tracks used tokens.
	const token = await handle.client.providerAuth.providerToken({ address: handle.address, leaseUuid: handle.lease.uuid });
	const history = await getLeaseReleases(handle.providerUrl, handle.lease.uuid, token, handle.client.fetch);
	return [...history.releases].sort((a, b) => b.version - a.version);
}

async function connection(handle: LeaseHandle): Promise<ConnectionDetails> {
	const info = await handle.client.getLeaseConnectionInfo({
		address: handle.address,
		leaseUuid: handle.lease.uuid,
		providerUuid: handle.lease.providerUuid
	});
	return info.connection;
}

export function urlOf(conn: ConnectionDetails | undefined, shape: Shape): string | undefined {
	if (!conn) return undefined;
	const service = shape.kind === 'stack' ? conn.services?.[shape.service] : undefined;
	const fqdn =
		service?.fqdn ||
		conn.fqdn ||
		conn.instances?.find((i) => i.fqdn)?.fqdn ||
		Object.values(conn.services ?? {}).find((s) => s.fqdn)?.fqdn;
	return fqdn ? `https://${fqdn}` : undefined;
}

function runningImages(conn: ConnectionDetails, shape: Shape): string[] {
	const instances = (shape.kind === 'stack' ? conn.services?.[shape.service]?.instances : undefined) ?? conn.instances ?? [];
	return instances.map((i) => i.image).filter((image): image is string => Boolean(image));
}

/** Fred reports the manifest as active and its container runs the image; returns the lease URL. */
async function verifyActive(handle: LeaseHandle, manifest: Record<string, unknown>, shape: Shape, image: string, attempts = 12): Promise<{ url: string; version: number }> {
	let last: unknown;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			const active = (await releases(handle)).find((r) => r.status.toLowerCase() === 'active');
			if (!active) throw new Error('Fred reports no active release');
			const deployed = decodeManifest(active);
			if (!deployed || canonical(deployed) !== canonical(manifest)) {
				throw new Error(`active Fred release ${active.version} is not the requested manifest`);
			}
			const conn = await connection(handle);
			const running = runningImages(conn, shape);
			if (running.length === 0 || running.some((r) => r !== image)) throw new Error(`the lease still runs ${running.join(', ')}`);
			const url = urlOf(conn, shape);
			if (!url) throw new Error('Fred returned no hostname for the lease');
			return { url, version: active.version };
		} catch (error) {
			last = error;
			if (attempt < attempts) await Bun.sleep(5_000);
		}
	}
	throw new Error('Fred did not report the requested manifest as running', { cause: last });
}

function updateOptions(handle: LeaseHandle) {
	return { providerUrl: handle.providerUrl, pollOptions: { intervalMs: 5_000, timeoutMs: 10 * 60_000 } };
}

function indeterminate(error: unknown): boolean {
	return error instanceof ManifestMCPError && error.code === ManifestMCPErrorCode.UPDATE_INDETERMINATE;
}

// ---- credit --------------------------------------------------------------------------------

type Credit = Readonly<{ balance: bigint; available: bigint }>;

async function credit(client: FredClient, address: string): Promise<Credit> {
	try {
		const account = await client.query.liftedinit.billing.v1.creditAccount({ tenant: address });
		const amount = (coins: readonly { denom: string; amount: string }[]) => BigInt(coins.find((c) => c.denom === PWR_DENOM)?.amount ?? '0');
		return { balance: amount(account.balances), available: amount(account.availableBalances) };
	} catch (error) {
		if (isNotFoundError(error)) return { balance: 0n, available: 0n }; // never funded
		throw error;
	}
}

/**
 * Best effort: a failed read must not fail a deploy that already succeeded. The balance and the
 * charges come from one block of the chain (credit.ts), as in the daily check. after is the
 * height of a transaction that changed the credit, so that the report includes it.
 */
async function reportRunway(network: Network, address: string, after?: string): Promise<string> {
	let snapshot: Awaited<ReturnType<typeof creditSnapshot>>;
	try {
		snapshot = await creditSnapshot(NETWORKS[network].restUrl, PWR_DENOM, address, { minHeight: after });
	} catch (error) {
		return `unavailable (${errorText(error)})`;
	}
	const { balance, owed, perSecond, days } = snapshot;
	if (perSecond === 0n) return `${pwr(balance)} (no active lease)`;
	const left = balance > owed ? balance - owed : 0n;
	const text = `${pwr(left)} left of ${pwr(balance)}, about ${days.toFixed(1)} days at ${pwr(perSecond * 3_600n)}/hour`;
	if (days < RUNWAY_WARNING_DAYS) {
		warn(`Lease credit runs out in about ${days.toFixed(1)} days. When it does, the lease closes and a new one gets a new hostname; fund the credit account (docs/deployment/fred.md).`);
	}
	return text;
}

// ---- commands ------------------------------------------------------------------------------

async function inspect(client: FredClient, address: string, lease: BrandedLease, settings: Settings, pinned: boolean) {
	const handle: LeaseHandle = {
		client,
		address,
		lease,
		providerUrl: await resolveProviderUrl(client, lease.providerUuid),
		deployment: settings.deployment,
		env: settings.env
	};
	const history = await releases(handle);
	const latest = history[0] ? decodeManifest(history[0]) : undefined;
	const activeRelease = history.find((r) => r.status.toLowerCase() === 'active');
	const active = activeRelease ? decodeManifest(activeRelease) : undefined;
	if (latest) {
		const foreign = imagesOf(latest).filter((image) => !isOurs(image, settings.repository));
		if (foreign.length > 0) {
			throw new Error(`lease ${lease.uuid} runs ${foreign.join(', ')}, not ${settings.repository}; refusing to replace it`);
		}
	} else if (!pinned) {
		throw new Error(`lease ${lease.uuid} has no retained manifest, so it cannot be identified as ${settings.service}; set the repository variable ${DEPLOYMENTS[settings.deployment].pinVariable} to adopt it`);
	}
	return { handle, shape: shapeOf(lease), active, activeRelease };
}

export async function deployExisting(client: FredClient, address: string, lease: BrandedLease, settings: Settings & { image: string; release: string }): Promise<void> {
	const { handle, shape, active, activeRelease } = await inspect(client, address, lease, settings, Boolean(settings.pinnedLease));
	const manifest = desiredManifest(shape, settings.image, settings.release);
	await output('lease_uuid', lease.uuid);
	log(`updating lease ${lease.uuid} via ${handle.providerUrl} (active release ${activeRelease?.version ?? 'none'})`);

	const deployedRelease = active ? labelOf(active) : undefined;
	if (superseded(deployedRelease, settings.release)) {
		const url = urlOf(await connection(handle).catch(() => undefined), shape);
		if (url) await output('url', url);
		await output('outcome', 'superseded');
		warn(`The lease already runs ${deployedRelease}, from a newer workflow run; left it unchanged.`);
		await summary(`### Alberto ${settings.deployment} lease unchanged`, '', `Lease \`${lease.uuid}\` already runs \`${deployedRelease}\`, from a newer run than \`${settings.release}\`.`);
		return;
	}

	let outcome = 'updated';
	if (active && canonical(active) === canonical(manifest)) {
		outcome = 'unchanged';
		log('the lease already runs this manifest; verifying only');
	} else {
		try {
			await client.updateApp({ address, leaseUuid: lease.uuid, manifest: JSON.stringify(manifest) }, updateOptions(handle));
		} catch (error) {
			if (indeterminate(error) || !active) throw error;
			throw await rollBack(handle, shape, active, error);
		}
	}

	let result: { url: string; version: number };
	try {
		result = await verifyActive(handle, manifest, shape, settings.image);
		await smoke(result.url, checks(handle, settings.release));
	} catch (error) {
		if (outcome === 'unchanged' || !active) throw error;
		throw await rollBack(handle, shape, active, error);
	}

	await output('url', result.url);
	await output('outcome', outcome);
	await summary(
		`### Alberto ${settings.deployment} lease ${outcome}`,
		'',
		'| | |',
		'|---|---|',
		`| URL | ${result.url} |`,
		`| Lease | \`${lease.uuid}\` |`,
		`| Image | \`${settings.image}\` |`,
		`| Release | \`${settings.release}\` (Fred version ${result.version}) |`,
		`| Credit | ${await reportRunway(settings.network, address)} |`
	);
	log(`${outcome}: ${result.url} runs ${settings.image}`);
}

/** False while Fred is still applying the newest release (status "deploying"), for up to 5 minutes. */
async function settled(handle: LeaseHandle): Promise<boolean> {
	for (let attempt = 1; attempt <= 30; attempt += 1) {
		try {
			if ((await releases(handle))[0]?.status.toLowerCase() !== 'deploying') return true;
		} catch {
			// provider briefly unreachable: keep waiting
		}
		if (attempt < 30) await Bun.sleep(10_000);
	}
	return false;
}

/** Put the previous manifest back after a failed update, then report both outcomes. */
async function rollBack(handle: LeaseHandle, shape: Shape, previous: Record<string, unknown>, cause: unknown): Promise<Error> {
	log(`update failed: ${errorText(cause)}`);
	const previousImage = imagesOf(previous)[0] ?? '';
	// An accepted update whose wait timed out may still be running; a second command would collide.
	if (!(await settled(handle))) {
		await summary(`### CRITICAL: Alberto ${handle.deployment} lease update failed while the provider was still applying it`, '', 'No rollback was sent. Check the lease by hand (docs/deployment/fred.md, Operations).');
		return new Error('CRITICAL: update failed and the provider is still applying it, so no rollback was sent', { cause });
	}
	// Fred refuses a bad update before touching the container, and restores the previous one when the
	// new container fails to start. Re-submitting would only restart a healthy app.
	try {
		const kept = await verifyActive(handle, previous, shape, previousImage, 1);
		await smoke(kept.url, checks(handle, labelOf(previous), { attempts: 3 }));
		await summary(`### Alberto ${handle.deployment} lease update failed`, '', `The lease still runs \`${previousImage}\` (Fred version ${kept.version}); nothing was rolled back.`);
		return new Error(`update failed; the lease still runs the previous release (${previousImage})`, { cause });
	} catch {
		log('the previous release is not serving; restoring its manifest');
	}
	try {
		await handle.client.updateApp(
			{ address: handle.address, leaseUuid: handle.lease.uuid, manifest: JSON.stringify(previous) },
			updateOptions(handle)
		);
		const restored = await verifyActive(handle, previous, shape, previousImage);
		await smoke(restored.url, checks(handle, labelOf(previous), { attempts: 12 }));
		await summary(`### Alberto ${handle.deployment} lease update failed and was rolled back`, '', `The lease runs \`${previousImage}\` again (Fred version ${restored.version}).`);
		return new Error(`update failed; previous release restored and serving (${previousImage})`, { cause });
	} catch (rollbackError) {
		await summary(`### CRITICAL: Alberto ${handle.deployment} lease update failed and the rollback did not verify`, '', 'Check the lease by hand (docs/deployment/fred.md, Operations).');
		return new AggregateError([cause, rollbackError], 'CRITICAL: update failed and the previous release could not be verified after rollback', { cause: rollbackError });
	}
}

/** PWR in the wallet itself, as opposed to its credit account. */
async function walletPwr(client: FredClient, address: string): Promise<bigint> {
	const { balance } = await client.query.cosmos.bank.v1beta1.balance({ address, denom: PWR_DENOM });
	return BigInt(balance?.amount ?? '0');
}

/**
 * Move PWR from the wallet into its credit account. This also creates the account on first use:
 * tokens sent straight to the credit address only count once the account exists.
 */
/** Returns the block the transfer is in, when the chain client reports one. */
async function fundCredit(client: FredClient, amount: bigint): Promise<string | undefined> {
	const result = await client.fundCredits({ amount: `${amount}${PWR_DENOM}` });
	log(`moved ${pwr(amount)} from the wallet into lease credit`);
	const height = (result as { height?: unknown } | undefined)?.height;
	return typeof height === 'string' && /^[1-9][0-9]*$/.test(height) ? height : undefined;
}

/** Before a lease is created: cover a shortfall of its credit reservation from the wallet, or refuse. */
async function ensureReservation(client: FredClient, address: string, settings: Settings, reservation: bigint): Promise<void> {
	const { available } = await credit(client, address);
	if (available >= reservation) return;
	const shortfall = reservation - available;
	const spendable = (await walletPwr(client, address)) - NETWORKS[settings.network].feeReserve;
	if (spendable < shortfall) {
		throw new Error(
			`a new ${settings.sku} lease reserves ${pwr(reservation)} of credit but ${address} has ${pwr(available)} available ` +
				`and ${pwr(spendable > 0n ? spendable : 0n)} to spare in the wallet; fund the wallet or its credit account first (docs/deployment/fred.md)`
		);
	}
	await fundCredit(client, shortfall);
}

export async function create(client: FredClient, address: string, settings: Settings & { image: string; release: string }): Promise<void> {
	const sku = await client.resolveSku({ size: settings.sku });
	const params = await client.getBillingParams();
	const unitSeconds = sku.billingUnit === 'day' ? 86_400n : sku.billingUnit === 'hour' ? 3_600n : undefined;
	if (sku.price?.denom === PWR_DENOM && unitSeconds !== undefined) {
		const reservation = (BigInt(sku.price.amount) * BigInt(params.minLeaseDuration) + unitSeconds - 1n) / unitSeconds;
		await ensureReservation(client, address, settings, reservation);
	}
	log(`no lease yet: creating a ${settings.sku} lease on provider ${sku.providerUuid}`);
	const shape: Shape = { kind: 'stack', service: settings.service };
	const manifest = desiredManifest(shape, settings.image, settings.release);
	const result = await client.deployApp(
		{ services: { [settings.service]: serviceConfig(settings.image, settings.release) }, size: settings.sku },
		{
			timeout: 15 * 60_000,
			pollOptions: { intervalMs: 5_000, timeoutMs: 10 * 60_000 },
			onLeaseCreated: async (leaseUuid) => {
				log(`lease created: ${leaseUuid}`);
				await output('lease_uuid', leaseUuid);
				await summary(`Created lease \`${leaseUuid}\`.`);
			}
		}
	);
	const lease = await client.getLease(result.lease_uuid);
	if (!lease) throw new Error(`lease ${result.lease_uuid} is missing on chain right after creation`);
	const handle: LeaseHandle = { client, address, lease, providerUrl: result.provider_url, deployment: settings.deployment, env: settings.env };
	const { url, version } = await verifyActive(handle, manifest, shape, settings.image);
	await smoke(url, checks(handle, settings.release));

	await output('url', url);
	await output('outcome', 'created');
	await summary(
		`### Alberto ${settings.deployment} lease created`,
		'',
		'| | |',
		'|---|---|',
		`| URL | ${url} |`,
		`| Lease | \`${result.lease_uuid}\` (${settings.sku}) |`,
		`| Image | \`${settings.image}\` |`,
		`| Release | \`${settings.release}\` (Fred version ${version}) |`,
		`| Credit | ${await reportRunway(settings.network, address)} |`,
		'',
		`Later runs find this lease on their own. Optionally pin it: set the repository variable \`${DEPLOYMENTS[settings.deployment].pinVariable}\` to this UUID.`
	);
	log(`created: ${url} runs ${settings.image}`);
}

/** Recover an interrupted initial upload without creating or changing any on-chain lease. */
export async function resume(client: FredClient, address: string, settings: Settings & { image: string; release: string }): Promise<void> {
	if (!settings.pinnedLease) throw new Error('resume requires MANIFEST_LEASE_UUID');
	const lease = await client.getLease(parseLeaseUuid(settings.pinnedLease));
	if (!lease || lease.tenant !== address) throw new Error('resume lease is missing or belongs to another wallet');
	if (lease.state !== LeaseState.LEASE_STATE_PENDING && lease.state !== LeaseState.LEASE_STATE_ACTIVE) {
		throw new Error(`cannot resume a ${stateName(lease.state)} lease`);
	}
	const shape = shapeOf(lease);
	if (shape.kind !== 'stack' || shape.service !== settings.service) throw new Error(`resume only supports the ${settings.service} service`);
	const manifest = desiredManifest(shape, settings.image, settings.release);
	const bytes = Buffer.from(JSON.stringify(manifest));
	const hash = createHash('sha256').update(bytes).digest();
	if (!hash.equals(Buffer.from(lease.metaHash))) {
		throw new Error('resume manifest does not match the on-chain hash; use the original image AND release ID from the failed run');
	}
	const providerUrl = await resolveProviderUrl(client, lease.providerUuid);
	if (lease.state === LeaseState.LEASE_STATE_PENDING) {
		const token = await client.providerAuth.leaseDataToken({ address, leaseUuid: lease.uuid, metaHashHex: hash.toString('hex') });
		try {
			await uploadLeaseData(providerUrl, lease.uuid, bytes, token, client.fetch);
		} catch (error) {
			// A duplicate upload is already queued; wait for it instead of creating a replacement.
			if (!(error instanceof Error && 'status' in error && error.status === 409)) throw error;
		}
	}
	await client.waitForAppReady({ address, leaseUuid: lease.uuid }, { timeoutMs: 10 * 60_000, intervalMs: 5_000 });
	const handle: LeaseHandle = { client, address, lease, providerUrl, deployment: settings.deployment, env: settings.env };
	const result = await verifyActive(handle, manifest, shape, settings.image);
	await smoke(result.url, checks(handle, settings.release));
	await output('lease_uuid', lease.uuid);
	await output('url', result.url);
	await output('outcome', 'resumed');
	await summary(`### Alberto ${settings.deployment} lease recovered`, '', `URL: ${result.url}`, `Lease: \`${lease.uuid}\``, `Image: \`${settings.image}\``);
	log(`resumed: ${result.url} runs ${settings.image}`);
}

async function plan(client: FredClient, address: string, settings: Settings): Promise<void> {
	log(`${settings.deployment} deployment wallet ${address} on ${NETWORKS[settings.network].chainId}`);
		const { balance: creditBalance, available } = await credit(client, address);
	log(`wallet ${pwr(await walletPwr(client, address))}; credit ${pwr(creditBalance)} (${pwr(available)} available for new leases)`);
	const lease = await findLease(client, address, settings.service, settings.pinnedLease);
	if (!lease) {
		const sku = await client.resolveSku({ size: settings.sku });
		log(`no lease: deploy would create a ${settings.sku} lease on provider ${sku.providerUuid} at ${sku.price?.amount ?? '?'} upwr per ${sku.billingUnit ?? '?'}`);
	} else {
		const { handle, shape, active, activeRelease } = await inspect(client, address, lease, settings, Boolean(settings.pinnedLease));
		const url = urlOf(await connection(handle).catch(() => undefined), shape);
		log(`lease ${lease.uuid} at ${url ?? '(no hostname)'} runs ${active ? imagesOf(active).join(', ') : 'nothing'} (Fred version ${activeRelease?.version ?? 'none'}, release ${active ? (labelOf(active) ?? 'unlabelled') : 'none'})`);
		if (settings.image && settings.release) {
			const manifest = desiredManifest(shape, settings.image, settings.release);
			const same = active !== undefined && canonical(active) === canonical(manifest);
			log(same ? 'deploy would verify only: the lease already runs this manifest' : `deploy would update it to ${JSON.stringify(manifest)}`);
		}
		log(`credit: ${await reportRunway(settings.network, address)}`);
	}
	if (settings.image && settings.release && !lease) {
		log(`manifest: ${JSON.stringify(desiredManifest({ kind: 'stack', service: settings.service }, settings.image, settings.release))}`);
	}
}

/**
 * Moves the PWR the wallet can spare into its credit account and reports the runway, so a deposit
 * is one transfer to the wallet. On mainnet the fee reserve stays behind. It does not ask the
 * testnet faucet: the faucet refuses GitHub's runners, and it gives less per day than a lease costs.
 */
export async function topUp(client: FredClient, address: string, settings: Settings): Promise<void> {
	const { feeReserve } = NETWORKS[settings.network];
	const spare = (await walletPwr(client, address)) - feeReserve;
	const moved = spare >= MIN_SWEEP;
	let fundedAt: string | undefined;
	if (moved) fundedAt = await fundCredit(client, spare);
	else log(`the wallet holds less than ${pwr(MIN_SWEEP)} beyond its fee reserve; nothing moved into credit`);

	const runway = await reportRunway(settings.network, address, fundedAt);
	log(`credit: ${runway}`);
	await summary(
		`### Alberto ${settings.deployment} credit top-up`,
		'',
		moved ? `- Moved ${pwr(spare)} from the wallet into credit.` : `- Nothing to move: the wallet holds less than ${pwr(MIN_SWEEP)} beyond its fee reserve.`,
		`- Credit: ${runway}`
	);
}

async function main(): Promise<void> {
	const command = process.argv[2];
	if (command !== 'deploy' && command !== 'plan' && command !== 'resume' && command !== 'topup') {
		throw new Error('usage: bun run lease.ts <deploy|plan|resume|topup>');
	}
	const settings = readSettings(command);
	const { client, close } = await connect(settings);
	try {
		const address = await client.signer.getAddress();
		checkWallet(settings.deployment, address);
		if (command === 'plan') return await plan(client, address, settings);
		if (command === 'topup') return await topUp(client, address, settings);
		const full = settings as Settings & { image: string; release: string };
		if (command === 'resume') return await resume(client, address, full);
		await output('image', full.image);
		// Every deploy also tops up, so a deposit made since the last one becomes credit before a
		// lease is created or runs dry. A failed top-up must not block the deploy itself.
		await topUp(client, address, settings).catch((error) => warn(`Credit top-up failed; deploying anyway: ${errorText(error)}`));
		const lease = await findLease(client, address, settings.service, settings.pinnedLease);
		if (lease) await deployExisting(client, address, lease, full);
		else await create(client, address, full);
	} finally {
		await close();
	}
}

if (import.meta.main) {
	try {
		await main();
	} catch (error) {
		const details = error instanceof AggregateError ? error.errors.map(errorText).join(' | ') : '';
		console.log(`::error title=Alberto lease::${(errorText(error) + (details ? ` [${details}]` : '')).replaceAll('%', '%25')}`);
		if (error instanceof ManifestMCPError && typeof error.details?.lease_uuid === 'string') {
			await output('lease_uuid', error.details.lease_uuid);
			await summary(`Lease involved: \`${oneLine(error.details.lease_uuid)}\`. Check it before re-running (docs/deployment/fred.md, Operations).`);
		}
		process.exit(1);
	}
}
