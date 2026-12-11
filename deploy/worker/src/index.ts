// Serves an Alberto hostname from its lease on Manifest Network, so the app keeps its origin
// (stored accounts, the Web3Auth allowlist) while the files come from the lease.
//
//   plain HTTP       redirected to HTTPS, whatever the path: the route matches both schemes
//   /api, /api/...   passed to the zone's own servers, which proxy the ledger nodes
//   everything else  GET and HEAD, fetched from https://<LEASE_HOST>
//
// API requests normally never get here: <hostname>/api and <hostname>/api/* have their own
// routes with no Worker (api-route.ts). The pass-through covers what those cannot match, a bare
// /api with a query string, and keeps the API working if they are ever removed.
//
// LEASE_HOST is set by the deploy job on every deploy (wrangler.toml).

export type Env = Readonly<{ LEASE_HOST?: string }>;

/** A lease hostname of a Manifest provider; anything else is a configuration error. */
const LEASE_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.manifest0\.net$/;

/** Request headers the static server can use. Cookies and credentials stay on this side. */
const FORWARDED = ['accept', 'accept-encoding', 'accept-language', 'cache-control', 'if-modified-since', 'if-none-match', 'if-range', 'range', 'user-agent'];

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
	new Response(`${body}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } });

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		// Never serve the wallet over plain HTTP: its code could be altered on the way, and it
		// would run on a second origin with its own storage. 308 keeps the method and the body.
		if (url.protocol === 'http:') {
			url.protocol = 'https:';
			return new Response(null, { status: 308, headers: { location: url.href, 'cache-control': 'no-store' } });
		}

		// On a zone route, fetching the incoming request goes to the servers behind the DNS record.
		if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return fetch(request);

		if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method not allowed', { allow: 'GET, HEAD' });

		const host = env.LEASE_HOST ?? '';
		if (!LEASE_HOST.test(host)) return text(503, 'Alberto is not configured: no lease to serve from');

		const headers = new Headers();
		for (const name of FORWARDED) {
			const value = request.headers.get(name);
			if (value !== null) headers.set(name, value);
		}

		// The path and the query are set on a URL that already has the lease's host. They must never
		// be resolved as a reference against it: "//other.example/x" is a reference that names a
		// host, and the Worker would then fetch that host and serve its answer as this site.
		let target: URL;
		try {
			target = new URL(`https://${host}/`);
		} catch {
			// A name the pattern lets through and URL parsing does not, such as "xn--.manifest0.net".
			return text(503, 'Alberto is not configured: no lease to serve from');
		}
		target.pathname = url.pathname;
		target.search = url.search;
		if (target.protocol !== 'https:' || target.host !== host) return text(400, 'Bad request');

		let upstream: Response;
		try {
			upstream = await fetch(target, { method: request.method, headers, redirect: 'manual' });
		} catch {
			return text(502, 'The Alberto lease did not answer');
		}

		const response = new Response(upstream.body, upstream);
		// The provider's proxy turns the image's DENY into SAMEORIGIN (deploy/nginx/security-headers.conf).
		response.headers.set('x-frame-options', 'DENY');
		// Keep a redirect on this hostname if the lease ever answers with its own.
		const location = response.headers.get('location');
		if (location !== null) {
			const target = new URL(location, `https://${host}`);
			if (target.host === host) response.headers.set('location', target.pathname + target.search + target.hash);
		}
		return response;
	}
};
