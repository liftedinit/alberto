// Offline checks of the credit check against a fake chain REST API. No network.
import { describe, expect, test } from 'bun:test';
import { PWR_DENOM } from './lease';
import { runway } from './runway';

const ADDR = 'manifest1tenant';
const item = (service: string, perSecond: string, quantity = '1') => ({ quantity, service_name: service, locked_price: { denom: PWR_DENOM, amount: perSecond } });

function chain(options: { leases: { uuid: string; items: ReturnType<typeof item>[] }[]; credit?: string; creditStatus?: number; pageSize?: number }) {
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
	return { urls, fetcher };
}

describe('the credit check', () => {
	test('reads the mainnet REST API and reports the days of credit left', async () => {
		// docker-nano: 3600 upwr per hour, stored as 1 upwr per second.
		const { urls, fetcher } = chain({ leases: [{ uuid: 'L1', items: [item('alberto', '1')] }], credit: String(86_400 * 45) });
		const result = await runway('production', 'mainnet', ADDR, fetcher);
		expect(result).toEqual({ lease: 'L1', balance: 3_888_000n, perSecond: 1n, days: 45 });
		expect(urls[0]).toBe(`https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/leases/tenant/${ADDR}?state_filter=LEASE_STATE_ACTIVE&pagination.limit=100`);
		expect(urls[1]).toBe(`https://nodes.manifest.network/manifest/api/liftedinit/billing/v1/credit/${ADDR}`);
	});

	test('counts every active lease of the wallet against the same credit, across pages', async () => {
		const { fetcher } = chain({
			leases: [{ uuid: 'other', items: [item('something-else', '2', '3')] }, { uuid: 'L2', items: [item('alberto-staging', '500')] }],
			credit: String(506 * 86_400 * 10),
			pageSize: 1
		});
		const result = await runway('staging', 'testnet', ADDR, fetcher);
		expect(result.lease).toBe('L2');
		expect(result.perSecond).toBe(506n);
		expect(result.days).toBe(10);
	});

	test('fails when the deployment has no active lease, even with credit left', async () => {
		const { fetcher } = chain({ leases: [{ uuid: 'L2', items: [item('alberto-staging', '500')] }], credit: '1000000000' });
		await expect(runway('production', 'mainnet', ADDR, fetcher)).rejects.toThrow('no active alberto lease');
	});

	test('fails when the credit account cannot be read', async () => {
		const { fetcher } = chain({ leases: [{ uuid: 'L1', items: [item('alberto', '1')] }], creditStatus: 503 });
		await expect(runway('production', 'mainnet', ADDR, fetcher)).rejects.toThrow('HTTP 503');
	});
});
