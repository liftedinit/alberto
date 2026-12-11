// Offline checks of the credit check against a fake chain REST API. No network.
import { describe, expect, test } from 'bun:test';
import { PWR_DENOM } from './lease';
import { runway } from './runway';

const ADDR = 'manifest1tenant';
const NOW = new Date('2026-12-11T12:00:00Z');
const DAY = 86_400;
const item = (service: string, perSecond: string, quantity = '1') => ({ quantity, service_name: service, locked_price: { denom: PWR_DENOM, amount: perSecond } });
/** A lease last settled the given number of days before NOW. */
const lease = (uuid: string, items: ReturnType<typeof item>[], settledDaysAgo = 0) => ({
	uuid,
	items,
	last_settled_at: new Date(NOW.getTime() - settledDaysAgo * DAY * 1000).toISOString()
});

function chain(options: { leases: ReturnType<typeof lease>[]; credit?: string; creditStatus?: number; pageSize?: number }) {
	const urls: string[] = [];
	const fetcher = (async (input: string | URL | Request) => {
		const url = new URL(String(input));
		urls.push(url.href);
		if (url.pathname.endsWith(`/credit/${ADDR}`)) {
			if (options.creditStatus) return Response.json({ code: 5 }, { status: options.creditStatus });
			return Response.json({ balances: [{ denom: 'umfx', amount: '5' }, { denom: PWR_DENOM, amount: options.credit ?? '0' }] });
		}
		const size = options.pageSize ?? 100;
		const start = Number(url.searchParams.get('pagination.key') ?? '0');
		const next = start + size < options.leases.length ? String(start + size) : null;
		return Response.json({ leases: options.leases.slice(start, start + size), pagination: { next_key: next } });
	}) as typeof fetch;
	return { urls, fetcher, now: NOW };
}

describe('the credit check', () => {
	test('reads the mainnet REST API and reports the days of credit left', async () => {
		// docker-nano: 3600 upwr per hour, stored as 1 upwr per second.
		const { urls, ...options } = chain({ leases: [lease('L1', [item('alberto', '1')])], credit: String(DAY * 45) });
		expect(await runway('production', 'mainnet', ADDR, options)).toEqual({ lease: 'L1', balance: 3_888_000n, owed: 0n, perSecond: 1n, days: 45 });
		expect(urls[0]).toBe(`https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/leases/tenant/${ADDR}?state_filter=LEASE_STATE_ACTIVE&pagination.limit=100`);
		expect(urls[1]).toBe(`https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/credit/${ADDR}`);
	});

	test('takes off what has accrued since the provider last withdrew', async () => {
		// 31 days of balance, 5 of them already owed: 26 days are left, not 31.
		const options = chain({ leases: [lease('L1', [item('alberto', '1')], 5)], credit: String(DAY * 31) });
		const result = await runway('production', 'mainnet', ADDR, options);
		expect(result.owed).toBe(BigInt(DAY * 5));
		expect(result.days).toBe(26);
	});

	test('reports no days left when more is owed than the balance holds', async () => {
		const options = chain({ leases: [lease('L1', [item('alberto', '1')], 10)], credit: String(DAY * 3) });
		expect((await runway('production', 'mainnet', ADDR, options)).days).toBe(0);
	});

	test('counts every active lease of the wallet against the same credit, across pages', async () => {
		const options = chain({
			leases: [lease('other', [item('something-else', '2', '3')], 1), lease('L2', [item('alberto-staging', '500')], 2)],
			credit: String(506 * DAY * 10 + 6 * DAY + 1000 * DAY),
			pageSize: 1
		});
		const result = await runway('staging', 'testnet', ADDR, options);
		expect(result.lease).toBe('L2');
		expect(result.perSecond).toBe(506n);
		expect(result.owed).toBe(BigInt(6 * DAY + 1000 * DAY));
		expect(result.days).toBe(10);
	});

	test('fails when the deployment has no active lease, even with credit left', async () => {
		const options = chain({ leases: [lease('L2', [item('alberto-staging', '500')])], credit: '1000000000' });
		await expect(runway('production', 'mainnet', ADDR, options)).rejects.toThrow('no active alberto lease');
	});

	test('with a pinned lease, fails when that lease is gone even if another one matches', async () => {
		const options = chain({ leases: [lease('survivor', [item('alberto', '1')])], credit: String(DAY * 400) });
		await expect(runway('production', 'mainnet', ADDR, { ...options, pinnedLease: 'pinned' })).rejects.toThrow('the pinned alberto lease is not active on manifest-ledger-mainnet: the production deployment is down. Active alberto leases: survivor');
		expect((await runway('production', 'mainnet', ADDR, { ...options, pinnedLease: 'survivor' })).lease).toBe('survivor');
	});

	test('without a pin, fails when two leases match, as a deploy would', async () => {
		const options = chain({ leases: [lease('A', [item('alberto', '1')]), lease('B', [item('alberto', '1')])], credit: String(DAY * 400) });
		await expect(runway('production', 'mainnet', ADDR, options)).rejects.toThrow('2 active alberto leases (A, B)');
		expect((await runway('production', 'mainnet', ADDR, { ...options, pinnedLease: 'B' })).lease).toBe('B');
	});

	test('fails when the credit account cannot be read', async () => {
		const options = chain({ leases: [lease('L1', [item('alberto', '1')])], creditStatus: 503 });
		await expect(runway('production', 'mainnet', ADDR, options)).rejects.toThrow('HTTP 503');
	});
});
