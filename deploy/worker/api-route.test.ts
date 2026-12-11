// Offline checks of the API route script against a fake Cloudflare API. No network.
import { describe, expect, test } from 'bun:test';
import { ensureApiRoutes } from './api-route';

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

describe('the API routes', () => {
	test('are created with no Worker when the zone has none, next to the Worker\'s own route', async () => {
		const { calls, fetcher } = cloudflare([{ id: '1', pattern: 'qa.liftedinit.tech/*', script: 'alberto-staging' }]);
		expect(await ensureApiRoutes('staging', 'token', fetcher)).toEqual({ 'qa.liftedinit.tech/api': 'created', 'qa.liftedinit.tech/api/*': 'created' });
		expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			'GET /zones?name=liftedinit.tech',
			'GET /zones/zone-qa/workers/routes',
			'POST /zones/zone-qa/workers/routes',
			'POST /zones/zone-qa/workers/routes'
		]);
		// Exactly /api and what is under it: /apiary stays with the app.
		expect(calls.slice(2).map((c) => c.body)).toEqual([{ pattern: 'qa.liftedinit.tech/api' }, { pattern: 'qa.liftedinit.tech/api/*' }]);
		expect(calls.every((c) => c.authorization === 'Bearer token')).toBe(true);
	});

	test('are left alone when they are already there, and only the missing one is created', async () => {
		const both = cloudflare([{ id: '1', pattern: 'alberto.app/*', script: 'alberto' }, { id: '2', pattern: 'alberto.app/api' }, { id: '3', pattern: 'alberto.app/api/*' }]);
		expect(await ensureApiRoutes('production', 'token', both.fetcher)).toEqual({ 'alberto.app/api': 'present', 'alberto.app/api/*': 'present' });
		expect(both.calls.some((c) => c.method === 'POST')).toBe(false);
		expect(both.calls[1].path).toBe('/zones/zone-prod/workers/routes');

		const one = cloudflare([{ id: '2', pattern: 'alberto.app/api' }]);
		expect(await ensureApiRoutes('production', 'token', one.fetcher)).toEqual({ 'alberto.app/api': 'present', 'alberto.app/api/*': 'created' });
		expect(one.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([{ pattern: 'alberto.app/api/*' }]);
	});

	test('are refused, and nothing is created, when one of them runs a Worker', async () => {
		const { calls, fetcher } = cloudflare([{ id: '2', pattern: 'alberto.app/api/*', script: 'something-else' }]);
		await expect(ensureApiRoutes('production', 'token', fetcher)).rejects.toThrow('alberto.app/api/* runs the Worker something-else');
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});

	test('fail clearly when the token cannot see the zone or cannot create a route', async () => {
		const hidden = cloudflare([], { zones: [] });
		await expect(ensureApiRoutes('production', 'token', hidden.fetcher)).rejects.toThrow('cannot see the zone alberto.app');
		const denied = cloudflare([], { failPost: true });
		await expect(ensureApiRoutes('staging', 'token', denied.fetcher)).rejects.toThrow('HTTP 403 for POST /zones/zone-qa/workers/routes: 10000 Authentication error');
	});
});
