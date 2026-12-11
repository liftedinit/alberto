// Offline checks of the Worker's routing against a fake lease and a fake zone origin. No network.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import worker from './index';

const LEASE = 'alberto-staging-65b781e.barney11.testnet.manifest0.net';
const ENV = { LEASE_HOST: LEASE };
const SITE = 'https://qa.liftedinit.tech';

type Call = { url: string; method: string; headers: Headers; redirect?: string };
let calls: Call[] = [];
let answer: (call: Call) => Response | Promise<Response>;

const realFetch = globalThis.fetch;
afterAll(() => {
	globalThis.fetch = realFetch;
});
beforeEach(() => {
	calls = [];
	answer = () => new Response('<div id="root"></div>', { headers: { 'content-type': 'text/html', 'x-frame-options': 'SAMEORIGIN', 'cache-control': 'no-cache' } });
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : undefined;
		const call: Call = {
			url: request ? request.url : String(input),
			method: request ? request.method : (init?.method ?? 'GET'),
			headers: new Headers(request ? request.headers : init?.headers),
			redirect: request ? request.redirect : init?.redirect
		};
		calls.push(call);
		return answer(call);
	}) as typeof fetch;
});

const get = (path: string, init?: RequestInit, env: { LEASE_HOST?: string } = ENV) => worker.fetch(new Request(`${SITE}${path}`, init), env);

describe('plain HTTP', () => {
	test('is redirected to HTTPS before anything is fetched, for the app and the API alike', async () => {
		for (const [path, method] of [['/', 'GET'], ['/assets/index-abc.js?v=1', 'GET'], ['/api/legacy', 'POST']] as const) {
			const response = await worker.fetch(new Request(`http://qa.liftedinit.tech${path}`, { method }), ENV);
			expect(response.status).toBe(308);
			expect(response.headers.get('location')).toBe(`${SITE}${path}`);
		}
		expect(calls).toHaveLength(0);
	});
});

describe('the app', () => {
	test('is fetched from the lease, same path and query, without following redirects', async () => {
		const response = await get('/assets/index-abc.js?v=1');
		expect(response.status).toBe(200);
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(`https://${LEASE}/assets/index-abc.js?v=1`);
		expect(calls[0].redirect).toBe('manual');
	});

	test('only ever fetches from the lease, whatever the path looks like', async () => {
		// "//example.com/" resolved against the lease URL would name example.com as the host: the
		// Worker would serve another site's page, and its scripts, as this one.
		const paths = ['//example.com/', '//example.com', '///example.com/', '/\\example.com/', '//example.com:443/x.js', '//user@example.com/', '//example.com/?a=1', '/%2F%2Fexample.com/', '/a//example.com/', '//'];
		for (const path of paths) {
			calls = [];
			await get(path);
			expect(calls).toHaveLength(1);
			const fetched = new URL(calls[0]?.url ?? '');
			expect(fetched.protocol).toBe('https:');
			expect(fetched.host).toBe(LEASE);
			expect(fetched.username).toBe('');
		}
		// The path reaches the lease as it was sent, for the lease to answer 404.
		calls = [];
		await get('//example.com/x.js?a=1');
		expect(calls[0]?.url).toBe(`https://${LEASE}//example.com/x.js?a=1`);
	});

	test('keeps the lease response and restores X-Frame-Options: DENY', async () => {
		const response = await get('/');
		expect(await response.text()).toBe('<div id="root"></div>');
		expect(response.headers.get('cache-control')).toBe('no-cache');
		expect(response.headers.get('x-frame-options')).toBe('DENY');
	});

	test('forwards caching and negotiation headers, never cookies or credentials', async () => {
		await get('/', { headers: { 'if-none-match': '"abc"', 'accept-language': 'fr', cookie: 'session=1', authorization: 'Bearer x' } });
		expect(calls[0].headers.get('if-none-match')).toBe('"abc"');
		expect(calls[0].headers.get('accept-language')).toBe('fr');
		expect(calls[0].headers.get('cookie')).toBeNull();
		expect(calls[0].headers.get('authorization')).toBeNull();
	});

	test('passes a lease error through unchanged', async () => {
		answer = () => new Response('not found', { status: 404 });
		expect((await get('/nope')).status).toBe(404);
	});

	test('keeps a redirect to the lease hostname on this hostname', async () => {
		answer = () => new Response(null, { status: 301, headers: { location: `https://${LEASE}/assets/?a=1` } });
		expect((await get('/assets')).headers.get('location')).toBe('/assets/?a=1');
		answer = () => new Response(null, { status: 302, headers: { location: 'https://example.com/elsewhere' } });
		expect((await get('/out')).headers.get('location')).toBe('https://example.com/elsewhere');
	});

	test('refuses other methods without contacting the lease', async () => {
		const response = await get('/', { method: 'POST', body: 'x' });
		expect(response.status).toBe(405);
		expect(response.headers.get('allow')).toBe('GET, HEAD');
		expect(calls).toHaveLength(0);
	});

	test('answers 502 when the lease cannot be reached', async () => {
		answer = () => {
			throw new Error('connection refused');
		};
		expect((await get('/')).status).toBe(502);
	});

	test('answers 503 without a lease hostname, or with one that is not a Manifest provider', async () => {
		for (const env of [{}, { LEASE_HOST: '' }, { LEASE_HOST: 'evil.example.com' }, { LEASE_HOST: 'manifest0.net.evil.example' }, { LEASE_HOST: 'a.manifest0.net/path' }, { LEASE_HOST: 'xn--.manifest0.net' }]) {
			expect((await get('/', undefined, env)).status).toBe(503);
		}
		expect(calls).toHaveLength(0);
	});
});

describe('the ledger API', () => {
	test('goes to the zone\'s own servers untouched, whatever the method', async () => {
		answer = () => new Response('{"ok":true}');
		for (const path of ['/api', '/api/', '/api/legacy', '/api/cosmos/bank/v1beta1/balances/x?a=1']) {
			calls = [];
			const response = await get(path, { method: 'POST', body: '{}', headers: { cookie: 'c=1' } });
			expect(await response.text()).toBe('{"ok":true}');
			expect(calls).toHaveLength(1);
			expect(calls[0].url).toBe(`${SITE}${path}`);
			expect(calls[0].method).toBe('POST');
			expect(calls[0].headers.get('cookie')).toBe('c=1');
		}
	});

	test('does not claim paths that only start with the same letters', async () => {
		await get('/apiary');
		expect(calls[0].url).toBe(`https://${LEASE}/apiary`);
	});
});
