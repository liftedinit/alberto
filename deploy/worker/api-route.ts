// Makes sure <hostname>/api* has a Workers route with no Worker, so that API requests go straight
// to the servers behind the DNS record: they never count against the Workers request limit and do
// not depend on the Worker. A route with no Worker cannot be written in wrangler.toml.
//
//   CLOUDFLARE_API_TOKEN=... bun api-route.ts <staging|production>
//
// The token needs Workers Routes Write on the zone, which the deploy token has. Changes nothing
// when the route is already there.

/** The hostnames of wrangler.toml, and the zones they are in. */
export const SITES = {
	staging: { zone: 'liftedinit.tech', hostname: 'qa.liftedinit.tech' },
	production: { zone: 'alberto.app', hostname: 'alberto.app' }
} as const;
export type Deployment = keyof typeof SITES;

const API = 'https://api.cloudflare.com/client/v4';

type Route = { id: string; pattern: string; script?: string | null };

async function call<T>(fetcher: typeof fetch, token: string, path: string, init: RequestInit = {}): Promise<T> {
	const response = await fetcher(`${API}${path}`, {
		...init,
		headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
		signal: AbortSignal.timeout(20_000)
	});
	const body = (await response.json().catch(() => undefined)) as { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } | undefined;
	if (!response.ok || !body?.success || body.result === undefined) {
		const errors = body?.errors?.map((e) => `${e.code ?? '?'} ${e.message ?? ''}`.trim()).join('; ');
		throw new Error(`Cloudflare answered HTTP ${response.status} for ${init.method ?? 'GET'} ${path}${errors ? `: ${errors}` : ''}`);
	}
	return body.result;
}

/** Returns what it did. Refuses to touch a route that already sends the API to some Worker. */
export async function ensureApiRoute(deployment: Deployment, token: string, fetcher: typeof fetch = fetch): Promise<'present' | 'created'> {
	const { zone, hostname } = SITES[deployment];
	const pattern = `${hostname}/api*`;
	const zones = await call<{ id: string; name: string }[]>(fetcher, token, `/zones?name=${encodeURIComponent(zone)}`);
	const id = zones.find((z) => z.name === zone)?.id;
	if (!id) throw new Error(`the token cannot see the zone ${zone}`);
	const routes = await call<Route[]>(fetcher, token, `/zones/${id}/workers/routes`);
	const existing = routes.find((route) => route.pattern === pattern);
	if (existing?.script) {
		throw new Error(`the route ${pattern} runs the Worker ${existing.script}; it must have no Worker (docs/deployment/fred.md)`);
	}
	if (existing) return 'present';
	await call<Route>(fetcher, token, `/zones/${id}/workers/routes`, { method: 'POST', body: JSON.stringify({ pattern }) });
	return 'created';
}

if (import.meta.main) {
	const deployment = process.argv[2];
	const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
	try {
		if (deployment !== 'staging' && deployment !== 'production') throw new Error('usage: bun api-route.ts <staging|production>');
		if (!token) throw new Error('CLOUDFLARE_API_TOKEN is required');
		const outcome = await ensureApiRoute(deployment, token);
		console.log(`${SITES[deployment].hostname}/api* has a route with no Worker (${outcome})`);
	} catch (error) {
		console.log(`::error title=Alberto API route::${(error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').replaceAll('%', '%25')}`);
		process.exit(1);
	}
}
