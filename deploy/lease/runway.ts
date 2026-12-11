// Checks, without any secret, that a deployment's lease is active and that its credit will last.
// Fails when it is not, so a scheduled run turns into a notification before the lease closes.
//
//   bun run runway.ts
//
// Environment:
//   ALBERTO_DEPLOYMENT  staging or production: the lease's service name.
//   MANIFEST_NETWORK    testnet or mainnet.
//   MANIFEST_ADDRESS    the deployment wallet's address (public).
//   MANIFEST_LEASE_UUID optional: the lease the deployment is pinned to; that exact lease must be active.
//   MIN_RUNWAY_DAYS     fail below this many days of credit; default 30.
import { appendFile } from 'node:fs/promises';
import { DEPLOYMENTS, NETWORKS, PWR_DENOM, type Deployment, type Network } from './lease';

type Coin = { denom: string; amount: string };
type Lease = { uuid: string; last_settled_at?: string | null; items?: { quantity?: string; locked_price?: Coin; service_name?: string }[] };

export type Runway = Readonly<{
	lease: string;
	/** The credit account's balance, which only goes down when a provider withdraws. */
	balance: bigint;
	/** Charges that have accrued since each lease was last settled and are not withdrawn yet. */
	owed: bigint;
	perSecond: bigint;
	/** Days until the balance, less what is already owed, is used up. */
	days: number;
}>;
export type RunwayOptions = Readonly<{ pinnedLease?: string; now?: Date; fetcher?: typeof fetch }>;

async function getJson(fetcher: typeof fetch, url: string): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetcher(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	return { status: response.status, body };
}

async function activeLeases(fetcher: typeof fetch, rest: string, address: string): Promise<Lease[]> {
	const leases: Lease[] = [];
	for (let key: string | undefined; ; ) {
		const page = new URL(`${rest}/liftedinit/billing/v1/leases/tenant/${address}`);
		page.searchParams.set('state_filter', 'LEASE_STATE_ACTIVE');
		page.searchParams.set('pagination.limit', '100');
		if (key) page.searchParams.set('pagination.key', key);
		const { status, body } = await getJson(fetcher, page.href);
		if (status !== 200) throw new Error(`the chain answered HTTP ${status} for the wallet's leases`);
		leases.push(...((body.leases as Lease[] | undefined) ?? []));
		key = (body.pagination as { next_key?: string | null } | undefined)?.next_key ?? undefined;
		if (!key) return leases;
	}
}

/**
 * Reads the chain's REST API only. Throws when the lease the deploy would use is not active: the
 * pinned one, or else the wallet's only lease with the deployment's service name.
 */
export async function runway(deployment: Deployment, network: Network, address: string, options: RunwayOptions = {}): Promise<Runway> {
	const fetcher = options.fetcher ?? fetch;
	const rest = NETWORKS[network].restUrl;
	const { service } = DEPLOYMENTS[deployment];
	const leases = await activeLeases(fetcher, rest, address);
	const matching = leases.filter((l) => l.items?.some((item) => item.service_name === service));
	let lease: Lease | undefined;
	if (options.pinnedLease) {
		lease = matching.find((l) => l.uuid === options.pinnedLease);
		if (!lease) throw new Error(`the pinned ${service} lease is not active on ${NETWORKS[network].chainId}: the ${deployment} deployment is down. Active ${service} leases: ${matching.map((l) => l.uuid).join(', ') || 'none'}`);
	} else {
		if (matching.length > 1) throw new Error(`${address} has ${matching.length} active ${service} leases (${matching.map((l) => l.uuid).join(', ')}); a deploy would refuse to choose. Pin one or close the others`);
		lease = matching[0];
		if (!lease) throw new Error(`${address} has no active ${service} lease on ${NETWORKS[network].chainId}: the ${deployment} deployment is down or was never created`);
	}

	// Every active lease of the wallet draws on the same credit. A provider only withdraws now and
	// then (weekly on mainnet), so what has accrued since the last settlement is still in the
	// balance but already spent.
	const now = (options.now ?? new Date()).getTime();
	let perSecond = 0n;
	let owed = 0n;
	for (const l of leases) {
		const settled = l.last_settled_at ? Date.parse(l.last_settled_at) : Number.NaN;
		const unsettledSeconds = Number.isFinite(settled) && now > settled ? BigInt(Math.floor((now - settled) / 1000)) : 0n;
		for (const item of l.items ?? []) {
			if (item.locked_price?.denom !== PWR_DENOM) continue;
			const rate = BigInt(item.locked_price.amount) * BigInt(item.quantity ?? '1');
			perSecond += rate;
			owed += rate * unsettledSeconds;
		}
	}
	const credit = await getJson(fetcher, `${rest}/liftedinit/billing/v1/credit/${address}`);
	if (credit.status !== 200) throw new Error(`the chain answered HTTP ${credit.status} for the wallet's credit account`);
	const balance = BigInt((credit.body.balances as Coin[] | undefined)?.find((c) => c.denom === PWR_DENOM)?.amount ?? '0');
	const left = balance > owed ? balance - owed : 0n;
	const days = perSecond === 0n ? Number.POSITIVE_INFINITY : Number(left / perSecond) / 86_400;
	return { lease: lease.uuid, balance, owed, perSecond, days };
}

if (import.meta.main) {
	const text = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ');
	try {
		const deployment = process.env.ALBERTO_DEPLOYMENT?.trim() as Deployment;
		const network = process.env.MANIFEST_NETWORK?.trim() as Network;
		const address = process.env.MANIFEST_ADDRESS?.trim() ?? '';
		const pinnedLease = process.env.MANIFEST_LEASE_UUID?.trim() || undefined;
		const minimum = Number(process.env.MIN_RUNWAY_DAYS?.trim() || '30');
		if (!(deployment in DEPLOYMENTS)) throw new Error('ALBERTO_DEPLOYMENT must be staging or production');
		if (!(network in NETWORKS)) throw new Error('MANIFEST_NETWORK must be testnet or mainnet');
		if (!/^manifest1[0-9a-z]{38,58}$/.test(address)) throw new Error('MANIFEST_ADDRESS must be the deployment wallet address, manifest1...');
		if (!Number.isFinite(minimum) || minimum < 0) throw new Error('MIN_RUNWAY_DAYS must be a number of days');

		const result = await runway(deployment, network, address, { pinnedLease });
		const pwr = (upwr: bigint) => `${(Number(upwr) / 1e6).toFixed(4)} PWR`;
		const line = `${pwr(result.balance)} of credit, ${pwr(result.owed)} of it already owed; about ${result.days.toFixed(1)} days left at ${pwr(result.perSecond * 86_400n)}/day (lease ${result.lease})`;
		console.log(`[runway] ${deployment}: ${line}`);
		if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Alberto ${deployment} credit\n\n${line}\n`);
		if (result.days < minimum) {
			throw new Error(`Lease credit runs out in about ${result.days.toFixed(1)} days, less than ${minimum}. When it does the lease closes and the site goes down. Send PWR to ${address} and run the topup command (docs/deployment/fred.md).`);
		}
	} catch (error) {
		console.log(`::error title=Alberto lease credit::${text(error).replaceAll('%', '%25')}`);
		process.exit(1);
	}
}
