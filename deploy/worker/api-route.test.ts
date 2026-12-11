// Offline checks of the API route script against a fake Cloudflare API. No network.
import { describe, expect, test } from 'bun:test';
import { ensureApiRoute } from './api-route';

type Route = { id: string; pattern: string; script?: string };
type Call = { method: string; path: string; body?: unknown; authorization: string | null };

function cloudflare(routes: Route[], options: { zones?: { id: string; name: string }[]; failPost?: boolean } = {}) {
	const calls: Call[] = [];
	const zones = options.zones ?? [{ id: 'zone-qa', name: 'liftedinit.tech' }, { id: 'zone-prod', name: 'alberto.app' }];
	const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const path = url.pathname.replace('/client/v4', '') + url.search;
		calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined, authorization: new Headers(init?.headers).get('authorization') });
		const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
		if (url.pathname.endsWith('/zones')) return ok(zones.filter((z) => z.name === url.searchParams.get('name')));
		if (method === 'GET') return ok(routes);
		if (options.failPost) return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 });
		return ok({ id: 'new', ...(init?.body ? JSON.parse(String(init.body)) : {}) });
	}) as typeof fetch;
	return { calls, fetcher };
}

describe('the API route', () => {
	test('is created with no Worker when the zone has none, next to the Worker\'s own route', async () => {
		const { calls, fetcher } = cloudflare([{ id: '1', pattern: 'qa.liftedinit.tech/*', script: 'alberto-staging' }]);
		expect(await ensureApiRoute('staging', 'token', fetcher)).toBe('created');
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			'GET /zones?name=liftedinit.tech',
			'GET /zones/zone-qa/workers/routes',
			'POST /zones/zone-qa/workers/routes'
		]);
		expect(calls[2].body).toEqual({ pattern: 'qa.liftedinit.tech/api*' });
		expect(calls.every((c) => c.authorization === 'Bearer token')).toBe(true);
	});

	test('is left alone when it is already there', async () => {
		const { calls, fetcher } = cloudflare([{ id: '1', pattern: 'alberto.app/*', script: 'alberto' }, { id: '2', pattern: 'alberto.app/api*' }]);
		expect(await ensureApiRoute('production', 'token', fetcher)).toBe('present');
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
		expect(calls[1].path).toBe('/zones/zone-prod/workers/routes');
	});

	test('is refused, and not replaced, when it runs a Worker', async () => {
		const { calls, fetcher } = cloudflare([{ id: '2', pattern: 'alberto.app/api*', script: 'something-else' }]);
		await expect(ensureApiRoute('production', 'token', fetcher)).rejects.toThrow('runs the Worker something-else');
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	test('fails clearly when the token cannot see the zone or cannot create the route', async () => {
		const hidden = cloudflare([], { zones: [] });
		await expect(ensureApiRoute('production', 'token', hidden.fetcher)).rejects.toThrow('cannot see the zone alberto.app');
		const denied = cloudflare([], { failPost: true });
		await expect(ensureApiRoute('staging', 'token', denied.fetcher)).rejects.toThrow('HTTP 403 for POST /zones/zone-qa/workers/routes: 10000 Authentication error');
	});
});
