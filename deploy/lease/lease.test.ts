// Offline checks of the deploy flows against a fake chain, provider and lease URL. No network.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManifestMCPError, ManifestMCPErrorCode } from '@manifest-network/manifest-sdk';
import { LeaseState } from '@manifest-network/manifest-sdk/deploy';
import { DEPLOYMENTS, RELEASE_LABEL, checkWallet, create, deployExisting, findLease, resume, superseded, topUp, type Settings } from './lease';

const dir = mkdtempSync(join(tmpdir(), 'alberto-lease-'));
process.env.GITHUB_OUTPUT = join(dir, 'output');
process.env.GITHUB_STEP_SUMMARY = join(dir, 'summary');
(Bun as unknown as { sleep: (ms: number) => Promise<void> }).sleep = async () => {}; // no real waits
const realFetch = globalThis.fetch;
const realLog = console.log;
console.log = () => {}; // the script's ::warning lines would become annotations on the CI run
afterAll(() => {
	globalThis.fetch = realFetch;
	console.log = realLog;
	rmSync(dir, { recursive: true, force: true });
});

const SERVICE = 'alberto-staging';
const REPO = 'ghcr.io/liftedinit/alberto-staging';
const OLD = `${REPO}@sha256:${'a'.repeat(64)}`;
const NEW = `${REPO}@sha256:${'b'.repeat(64)}`;
const ADDR = 'manifest1tenant';
const PWR = 'factory/manifest1afk9zr2hn2jsac63h4hm60vl9z3e5u69gndzf7c99cqge3vzwjzsfmy9qj/upwr';
const SETTINGS = {
	deployment: 'staging',
	network: 'testnet',
	service: SERVICE,
	repository: REPO,
	env: 'staging',
	image: NEW,
	release: 'new-200-1',
	sku: 'docker-micro'
} as const satisfies Settings;

/**
 * The service definition the script must send: pinned here so a change to it is deliberate. Keys
 * are in the order the SDK writes them, because the chain stores a hash of the manifest's bytes
 * and the recovery tests below compare against it.
 */
const service = (image: string, release: string) => ({
	image,
	ports: { '8080/tcp': {} },
	health_check: {
		test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:8080/healthz'],
		interval: '30s',
		timeout: '5s',
		retries: 3,
		start_period: '10s'
	},
	stop_grace_period: '20s',
	labels: { [RELEASE_LABEL]: release }
});
const stack = (image: string, release: string) => ({ services: { [SERVICE]: service(image, release) } });
const encode = (manifest: unknown) => Buffer.from(JSON.stringify(manifest)).toString('base64');

type Release = { version: number; status: string; manifest: string; image: string; created_at: string };
type World = {
	releases: Release[];
	running: string;
	/** Release label of the running manifest: what the public /release.json reports. */
	runningRelease: string | undefined;
	healthy: (image: string) => boolean;
	updates: string[];
	deploys: number;
	leases: Partial<Record<LeaseState, unknown[]>>;
	credit: bigint;
	wallet: bigint;
	funded: bigint[];
	serviceName: string;
	failFirstUpdate?: ManifestMCPErrorCode;
	stuckFirstUpdate?: boolean;
};

function lease(uuid: string, serviceName = SERVICE) {
	return {
		uuid,
		tenant: ADDR,
		providerUuid: 'provider-1',
		state: LeaseState.LEASE_STATE_ACTIVE,
		items: [{ skuUuid: 'sku-1', quantity: 1n, lockedPrice: { denom: PWR, amount: '1' }, serviceName, customDomain: '' }]
	};
}

function world(overrides: Partial<World> = {}): World {
	return {
		releases: [{ version: 1, status: 'active', manifest: encode(stack(OLD, 'old-100-1')), image: 'stack', created_at: '' }],
		running: OLD,
		runningRelease: 'old-100-1',
		healthy: () => true,
		updates: [],
		deploys: 0,
		leases: { [LeaseState.LEASE_STATE_ACTIVE]: [lease('L1')] },
		credit: 10_000_000n,
		wallet: 0n,
		funded: [],
		serviceName: SERVICE,
		...overrides
	};
}

/**
 * The chain's REST API, which the credit report reads at one block: the world's active leases and
 * credit balance. Undefined for any other URL.
 */
function chainRest(w: World, input: string | URL | Request): Response | undefined {
	const url = new URL(String(input));
	if (!url.pathname.startsWith('/manifest/')) return undefined;
	const at = { headers: { 'grpc-metadata-x-cosmos-block-height': '500' } };
	if (url.pathname.endsWith('/blocks/latest')) return Response.json({ block: { header: { height: '500', time: new Date().toISOString() } } });
	if (url.pathname.includes('/billing/v1/credit/')) return Response.json({ balances: [{ denom: PWR, amount: String(w.credit) }] }, at);
	if (url.pathname.includes('/billing/v1/leases/tenant/')) {
		const active = (w.leases[LeaseState.LEASE_STATE_ACTIVE] ?? []) as (ReturnType<typeof lease> & { lastSettledAt?: Date })[];
		const leases = active.map((l) => ({
			uuid: l.uuid,
			last_settled_at: l.lastSettledAt?.toISOString() ?? null,
			items: l.items.map((item) => ({ quantity: String(item.quantity), locked_price: item.lockedPrice, service_name: item.serviceName }))
		}));
		return Response.json({ leases, pagination: { next_key: null } }, at);
	}
	return new Response('not found', { status: 404 });
}

/** Fred-like provider: an accepted manifest becomes the active release and its image runs. */
function activate(w: World, manifest: string): void {
	for (const r of w.releases) if (r.status === 'active') r.status = 'superseded';
	w.releases.unshift({ version: w.releases.length + 1, status: 'active', manifest: Buffer.from(manifest).toString('base64'), image: 'stack', created_at: '' });
	const parsed = JSON.parse(manifest);
	const running = parsed.services ? parsed.services[SERVICE] : parsed;
	w.running = running.image;
	w.runningRelease = running.labels?.[RELEASE_LABEL];
}

function client(w: World): never {
	const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
	// Whatever else answers requests in a test, the chain's REST API is this world's.
	const other = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => chainRest(w, input) ?? other(input, init)) as typeof fetch;
	const instances = () => [{ instance_index: 0, container_id: 'c1', image: w.running, status: 'running', fqdn: 'lease.example' }];
	const fake = {
		fetch: async (input: string | URL | Request) => {
			if (String(input).endsWith('/releases')) return json({ lease_uuid: 'L1', tenant: ADDR, provider_uuid: 'provider-1', releases: w.releases });
			throw new Error(`unexpected provider request ${String(input)}`);
		},
		query: {
			cosmos: { bank: { v1beta1: { balance: async () => ({ balance: { denom: PWR, amount: String(w.wallet) } }) } } },
			liftedinit: {
				sku: { v1: { provider: async () => ({ provider: { apiUrl: 'https://provider.example/api/fred' } }) } },
				billing: {
					v1: {
						creditAccount: async () => ({
							balances: [{ denom: PWR, amount: String(w.credit) }],
							availableBalances: [{ denom: PWR, amount: String(w.credit) }]
						})
					}
				}
			}
		},
		providerAuth: { providerToken: async () => 'token' },
		fundCredits: async ({ amount }: { amount: string }) => {
			const moved = BigInt(amount.replace(PWR, ''));
			if (moved > w.wallet) throw new Error('insufficient funds');
			w.wallet -= moved;
			w.credit += moved;
			w.funded.push(moved);
			return {};
		},
		getLease: async (uuid: string) => lease(uuid, w.serviceName),
		getLeasesByTenant: async ({ stateFilter, offset = 0n, limit = 50n }: { stateFilter: LeaseState; offset?: bigint; limit?: bigint }) => ({
			leases: (w.leases[stateFilter] ?? []).slice(Number(offset), Number(offset + limit)),
			total: BigInt((w.leases[stateFilter] ?? []).length)
		}),
		getLeaseConnectionInfo: async () => ({
			lease_uuid: 'L1',
			tenant: ADDR,
			provider_uuid: 'provider-1',
			connection: w.serviceName
				? { host: 'h', services: { [w.serviceName]: { fqdn: 'lease.example', instances: instances() } } }
				: { host: 'h', fqdn: 'lease.example', instances: instances() }
		}),
		updateApp: async ({ manifest }: { manifest: string }) => {
			w.updates.push(manifest);
			if (w.stuckFirstUpdate && w.updates.length === 1) {
				w.releases.unshift({ version: w.releases.length + 1, status: 'deploying', manifest: Buffer.from(manifest).toString('base64'), image: 'stack', created_at: '' });
				throw new ManifestMCPError(ManifestMCPErrorCode.MAINTENANCE_WAIT_FAILED, 'readiness deadline');
			}
			if (w.failFirstUpdate && w.updates.length === 1) throw new ManifestMCPError(w.failFirstUpdate, 'provider error');
			activate(w, manifest);
			return { lease_uuid: 'L1', status: 'accepted' };
		},
		resolveSku: async () => ({ skuUuid: 'sku-1', providerUuid: 'provider-1', name: 'docker-micro', price: { denom: PWR, amount: '1800000' }, billingUnit: 'hour', active: true }),
		getBillingParams: async () => ({ minLeaseDuration: 3600n }),
		deployApp: async (spec: { services: Record<string, ReturnType<typeof service>> }, options: { onLeaseCreated?: (uuid: string, url: string) => Promise<void> }) => {
			w.deploys += 1;
			await options.onLeaseCreated?.('L-new', 'https://provider.example/api/fred');
			w.serviceName = SERVICE;
			activate(w, JSON.stringify({ services: spec.services }));
			w.leases[LeaseState.LEASE_STATE_ACTIVE] = [lease('L-new')];
			return { lease_uuid: 'L-new', provider_uuid: 'provider-1', provider_url: 'https://provider.example/api/fred', state: LeaseState.LEASE_STATE_ACTIVE };
		}
	};
	return fake as never;
}

/** The public lease URL: serves the running Alberto build unless its image is unhealthy. */
function serve(w: World): void {
	const headers = {
		'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
		'x-frame-options': 'SAMEORIGIN', // what a provider proxy turns DENY into
		'x-content-type-options': 'nosniff',
		'referrer-policy': 'strict-origin-when-cross-origin'
	};
	globalThis.fetch = (async (input: string | URL | Request) => {
		const chain = chainRest(w, input);
		if (chain) return chain;
		const path = new URL(String(input)).pathname;
		if (!w.healthy(w.running)) return new Response('bad gateway', { status: 502 });
		if (path === '/healthz') return new Response('ok\n');
		if (path === '/') {
			return new Response('<!doctype html><html><body><div id="root"></div><script type="module" crossorigin src="/assets/index-abc.js"></script></body></html>', {
				headers: { ...headers, 'content-type': 'text/html; charset=utf-8' }
			});
		}
		if (path === '/assets/index-abc.js') return new Response('console.log(1)', { headers: { ...headers, 'content-type': 'application/javascript; charset=utf-8' } });
		if (path === '/release.json') return new Response(JSON.stringify({ release: w.runningRelease, env: 'staging' }), { headers: { ...headers, 'content-type': 'application/json' } });
		return new Response('not found', { status: 404 });
	}) as typeof fetch;
}

const outputs = () => readFileSync(process.env.GITHUB_OUTPUT as string, 'utf8');
const summaries = () => readFileSync(process.env.GITHUB_STEP_SUMMARY as string, 'utf8');
const deploy = (w: World, l = lease('L1', w.serviceName)) => deployExisting(client(w), ADDR, l as never, SETTINGS);

beforeEach(() => {
	writeFileSync(process.env.GITHUB_OUTPUT as string, '');
	writeFileSync(process.env.GITHUB_STEP_SUMMARY as string, '');
});

describe('the deployment wallet', () => {
	test('accepts the key of the wallet written in the script', () => {
		expect(() => checkWallet('staging', DEPLOYMENTS.staging.wallet)).not.toThrow();
		expect(() => checkWallet('production', DEPLOYMENTS.production.wallet)).not.toThrow();
	});

	test('refuses any other key, naming both addresses', () => {
		expect(() => checkWallet('production', ADDR)).toThrow(`MANIFEST_MNEMONIC is the key of ${ADDR}, but the production deployment's wallet is ${DEPLOYMENTS.production.wallet}`);
		expect(() => checkWallet('staging', `${DEPLOYMENTS.staging.wallet}x`)).toThrow('Nothing was changed');
		expect(() => checkWallet('production', '')).toThrow('Nothing was changed');
	});

	test('is a Manifest address', () => {
		for (const { wallet } of Object.values(DEPLOYMENTS)) expect(wallet).toMatch(/^manifest1[02-9ac-hj-np-z]{38}$/);
	});
});

describe('release ordering', () => {
	test('a newer run supersedes, an unordered release never blocks', () => {
		expect(superseded('a-300-1', 'b-200-1')).toBe(true);
		expect(superseded('a-200-1', 'b-300-1')).toBe(false);
		expect(superseded('a-200-2', 'a-200-1')).toBe(true);
		expect(superseded(undefined, 'b-1-1')).toBe(false);
		expect(superseded('made-by-hand', 'b-1-1')).toBe(false);
	});
});

describe('finding the lease', () => {
	test('refuses a pending lease and several active ones', async () => {
		const w = world({ leases: { [LeaseState.LEASE_STATE_PENDING]: [lease('P')] } });
		await expect(findLease(client(w), ADDR, SERVICE)).rejects.toThrow(/pending lease/);
		w.leases = { [LeaseState.LEASE_STATE_ACTIVE]: [lease('A'), lease('B')] };
		await expect(findLease(client(w), ADDR, SERVICE)).rejects.toThrow(/2 active leases/);
	});

	test('returns the only active lease, or none', async () => {
		const w = world({ leases: {} });
		expect(await findLease(client(w), ADDR, SERVICE)).toBeUndefined();
		w.leases = { [LeaseState.LEASE_STATE_ACTIVE]: [lease('A')] };
		expect(String((await findLease(client(w), ADDR, SERVICE))?.uuid)).toBe('A');
	});

	test('ignores the other deployment and unrelated leases in the same wallet', async () => {
		const w = world({
			leases: {
				[LeaseState.LEASE_STATE_ACTIVE]: [lease('production', 'alberto'), lease('staging')],
				[LeaseState.LEASE_STATE_PENDING]: [lease('other-pending', 'another-app')]
			}
		});
		expect(String((await findLease(client(w), ADDR, SERVICE))?.uuid)).toBe('staging');
		expect(String((await findLease(client(w), ADDR, 'alberto'))?.uuid)).toBe('production');
		w.leases[LeaseState.LEASE_STATE_ACTIVE] = [lease('production', 'alberto')];
		expect(await findLease(client(w), ADDR, SERVICE)).toBeUndefined();
	});

	test('finds the lease beyond the first page, and refuses duplicates across pages', async () => {
		const others = Array.from({ length: 50 }, (_, i) => lease(`other-${i}`, 'web'));
		const w = world({ leases: { [LeaseState.LEASE_STATE_ACTIVE]: [...others, lease('staging')] } });
		expect(String((await findLease(client(w), ADDR, SERVICE))?.uuid)).toBe('staging');
		w.leases[LeaseState.LEASE_STATE_ACTIVE] = [lease('staging-1'), ...others, lease('staging-2')];
		await expect(findLease(client(w), ADDR, SERVICE)).rejects.toThrow(/2 active leases/);
	});
});

describe('updating', () => {
	test('submits the new image and verifies the public URL serves that release', async () => {
		const w = world();
		serve(w);
		await deploy(w);
		expect(w.updates).toHaveLength(1);
		expect(JSON.parse(w.updates[0])).toEqual(stack(NEW, 'new-200-1'));
		expect(outputs()).toContain('outcome=updated');
		expect(outputs()).toContain('url=https://lease.example');
	});

	test('only verifies when the lease already runs the manifest', async () => {
		const w = world({ releases: [{ version: 3, status: 'active', manifest: encode(stack(NEW, 'new-200-1')), image: 'stack', created_at: '' }], running: NEW, runningRelease: 'new-200-1' });
		serve(w);
		await deploy(w);
		expect(w.updates).toHaveLength(0);
		expect(outputs()).toContain('outcome=unchanged');
	});

	test('leaves a lease alone that runs a newer workflow run', async () => {
		const w = world({ releases: [{ version: 5, status: 'active', manifest: encode(stack(OLD, 'newer-300-1')), image: 'stack', created_at: '' }] });
		serve(w);
		await deploy(w);
		expect(w.updates).toHaveLength(0);
		expect(outputs()).toContain('outcome=superseded');
	});

	test('keeps the shape of a flat lease made by hand', async () => {
		const tagged = `${REPO}:0.1.0`;
		const w = world({ releases: [{ version: 1, status: 'active', manifest: encode({ image: tagged, ports: { '8080/tcp': {} } }), image: tagged, created_at: '' }], running: tagged, serviceName: '' });
		serve(w);
		await deploy(w);
		expect(JSON.parse(w.updates[0])).toEqual(service(NEW, 'new-200-1'));
	});

	test('refuses a lease that runs another image, including the other deployment\'s', async () => {
		for (const foreign of ['docker.io/someone/else:1', `ghcr.io/liftedinit/alberto@sha256:${'c'.repeat(64)}`]) {
			const w = world({ releases: [{ version: 1, status: 'active', manifest: encode(stack(foreign, 'x')), image: 'stack', created_at: '' }] });
			serve(w);
			await expect(deploy(w)).rejects.toThrow(/refusing to replace/);
			expect(w.updates).toHaveLength(0);
		}
	});
});

describe('failures', () => {
	test('rolls back when the new version does not serve', async () => {
		const w = world({ healthy: (image) => image !== NEW });
		serve(w);
		await expect(deploy(w)).rejects.toThrow(/previous release restored/);
		expect(w.updates).toHaveLength(2);
		expect(JSON.parse(w.updates[1])).toEqual(stack(OLD, 'old-100-1'));
		expect(w.running).toBe(OLD);
	});

	test('rolls back when the public URL keeps serving another release', async () => {
		const w = world();
		serve(w);
		const serving = globalThis.fetch;
		// An edge in front of the lease that still answers with the old build.
		globalThis.fetch = (async (input: string | URL | Request) =>
			new URL(String(input)).pathname === '/release.json'
				? new Response(JSON.stringify({ release: 'old-100-1', env: 'staging' }))
				: serving(input)) as typeof fetch;
		await expect(deploy(w)).rejects.toThrow(/previous release restored/);
		expect(w.updates).toHaveLength(2);
	});

	test('does not re-submit when the provider kept the previous release', async () => {
		const w = world({ failFirstUpdate: ManifestMCPErrorCode.MAINTENANCE_REQUEST_FAILED });
		serve(w);
		await expect(deploy(w)).rejects.toThrow(/still runs the previous release/);
		expect(w.updates).toHaveLength(1);
	});

	test('sends no rollback while the provider is still applying the update', async () => {
		const w = world({ stuckFirstUpdate: true });
		serve(w);
		await expect(deploy(w)).rejects.toThrow(/still applying it/);
		expect(w.updates).toHaveLength(1);
	});

	test('never follows an update of unknown outcome with another command', async () => {
		const w = world({ failFirstUpdate: ManifestMCPErrorCode.UPDATE_INDETERMINATE });
		serve(w);
		await expect(deploy(w)).rejects.toThrow(ManifestMCPError);
		expect(w.updates).toHaveLength(1);
	});
});

describe('creating', () => {
	test('refuses before any transaction when neither credit nor the wallet covers the reservation', async () => {
		const w = world({ credit: 100n, wallet: 1_000_000n, leases: {} });
		await expect(create(client(w), ADDR, SETTINGS)).rejects.toThrow(/reserves 1.8000 PWR/);
		expect(w.funded).toHaveLength(0);
		expect(w.deploys).toBe(0);
	});

	test('covers a credit shortfall from the wallet, then creates the lease', async () => {
		const w = world({ releases: [], leases: {}, serviceName: '', credit: 0n, wallet: 10_000_000n });
		serve(w);
		await create(client(w), ADDR, SETTINGS);
		expect(w.funded).toEqual([1_800_000n]);
		expect(w.deploys).toBe(1);
	});

	test('on mainnet keeps the fee reserve in the wallet', async () => {
		const w = world({ releases: [], leases: {}, serviceName: '', credit: 0n, wallet: 2_500_000n });
		await expect(create(client(w), ADDR, { ...SETTINGS, network: 'mainnet' })).rejects.toThrow(/1.5000 PWR to spare/);
		expect(w.funded).toHaveLength(0);
	});

	test('creates a stack lease and verifies it serves', async () => {
		const w = world({ releases: [], leases: {}, serviceName: '' });
		serve(w);
		await create(client(w), ADDR, SETTINGS);
		expect(w.funded).toHaveLength(0);
		expect(w.deploys).toBe(1);
		expect(JSON.parse(Buffer.from(w.releases[0].manifest, 'base64').toString())).toEqual(stack(NEW, 'new-200-1'));
		expect(outputs()).toContain('lease_uuid=L-new');
		expect(outputs()).toContain('outcome=created');
		// Where to pin it: each deployment has its own repository variable.
		expect(summaries()).toContain('repository variable `STAGING_LEASE_UUID`');
	});
});

describe('topping up credit', () => {
	test('moves all PWR in the wallet into credit and reports the runway', async () => {
		const w = world({ wallet: 10_000_000n });
		await topUp(client(w), ADDR, SETTINGS);
		expect(w.funded).toEqual([10_000_000n]);
		expect(w.wallet).toBe(0n);
		expect(w.credit).toBe(20_000_000n);
		expect(summaries()).toContain('Moved 10.0000 PWR from the wallet into credit');
	});

	test('reports the runway without what is already owed to the provider', async () => {
		// 1 upwr per second, last settled two days ago, five days of balance: three days are left.
		const unsettled = { ...lease('L1'), lastSettledAt: new Date(Date.now() - 2 * 86_400_000) };
		const w = world({ credit: 5n * 86_400n, leases: { [LeaseState.LEASE_STATE_ACTIVE]: [unsettled] } });
		await topUp(client(w), ADDR, SETTINGS);
		expect(summaries()).toContain('about 3.0 days');
	});

	test('reads the balance and the charges at one block of the chain', async () => {
		const w = world({ credit: 5n * 86_400n });
		const heights: (string | null)[] = [];
		const c = client(w);
		const answering = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (!String(input).endsWith('/blocks/latest')) heights.push(new Headers(init?.headers).get('x-cosmos-block-height'));
			return answering(input, init);
		}) as typeof fetch;
		await topUp(c, ADDR, SETTINGS);
		expect(heights).toEqual(['500', '500']);
		expect(summaries()).toContain('about 5.0 days');
	});

	test('sends no transaction for less than 1 PWR', async () => {
		const w = world({ wallet: 500_000n });
		await topUp(client(w), ADDR, SETTINGS);
		expect(w.funded).toHaveLength(0);
		expect(summaries()).toContain('Nothing to move');
	});

	test('on mainnet leaves the fee reserve in the wallet', async () => {
		const w = world({ wallet: 10_000_000n });
		await topUp(client(w), ADDR, { ...SETTINGS, network: 'mainnet' });
		expect(w.funded).toEqual([9_000_000n]);
		expect(w.wallet).toBe(1_000_000n);
	});

	test('on mainnet moves nothing when only the fee reserve is left', async () => {
		const w = world({ wallet: 1_900_000n });
		await topUp(client(w), ADDR, { ...SETTINGS, network: 'mainnet' });
		expect(w.funded).toHaveLength(0);
		expect(w.wallet).toBe(1_900_000n);
	});
});

describe('recovering a pending upload', () => {
	const uuid = '01a17d8f-df06-78d0-9808-be10710cb1a6';
	function recovery(overrides: Record<string, unknown> = {}, uploadStatus = 200) {
		const w = world({ releases: [] });
		serve(w);
		let uploads = 0;
		const bytes = JSON.stringify(stack(NEW, SETTINGS.release));
		const base = client(w) as unknown as { fetch: typeof fetch };
		const fake = {
			...base,
			getLease: async () => ({ ...lease(uuid), state: LeaseState.LEASE_STATE_PENDING, metaHash: createHash('sha256').update(bytes).digest(), ...overrides }),
			providerAuth: { providerToken: async () => 'token', leaseDataToken: async () => 'upload-token' },
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				if (String(input).endsWith('/data')) {
					uploads++;
					expect(Buffer.from(init?.body as Uint8Array).toString()).toBe(bytes);
					return new Response('', { status: uploadStatus });
				}
				return base.fetch(input, init);
			},
			waitForAppReady: async () => {
				activate(w, bytes);
				return {};
			}
		};
		return { w, fake: fake as never, uploads: () => uploads };
	}
	const settings = { ...SETTINGS, pinnedLease: uuid };

	test('uploads only the committed manifest and verifies without creating a lease', async () => {
		const r = recovery();
		await resume(r.fake, ADDR, settings);
		expect(r.uploads()).toBe(1);
		expect(r.w.deploys).toBe(0);
		expect(outputs()).toContain('outcome=resumed');
	});

	test('waits and verifies when the provider already received the payload', async () => {
		const r = recovery({}, 409);
		await resume(r.fake, ADDR, settings);
		expect(r.uploads()).toBe(1);
		expect(outputs()).toContain('outcome=resumed');
	});

	test('refuses different bytes, another wallet, another service, or a closed lease before upload', async () => {
		for (const override of [
			{ metaHash: new Uint8Array(32) },
			{ tenant: 'another-wallet' },
			{ items: lease(uuid, 'alberto').items },
			{ state: LeaseState.LEASE_STATE_CLOSED }
		]) {
			const r = recovery(override);
			await expect(resume(r.fake, ADDR, settings)).rejects.toThrow();
			expect(r.uploads()).toBe(0);
		}
	});
});
