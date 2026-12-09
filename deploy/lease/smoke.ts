// Checks that a URL serves an Alberto build: /healthz, the app shell and its entry script, the
// response headers from deploy/nginx, and /release.json. Used on the candidate container in CI and
// on the lease after a deploy.
//
//   bun deploy/lease/smoke.ts http://127.0.0.1:18080 [attempts] [delay-ms]
//   EXPECTED_ENV=staging EXPECTED_RELEASE=<release id> narrow the check to one build.
//
// No dependencies, so the image job can run it without installing anything.

export type SmokeOptions = Readonly<{
	/** Release ID that /release.json must report. */
	expectedRelease?: string;
	/** Build mode that /release.json must report: staging or prod. */
	expectedEnv?: string;
	attempts?: number;
	delayMs?: number;
	log?: (message: string) => void;
}>;

const REQUEST_TIMEOUT_MS = 10_000;
/** deploy/nginx/security-headers.conf. */
const CONTENT_SECURITY_POLICY = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

async function get(base: URL, path: string): Promise<{ type: string; body: string; headers: Headers }> {
	const response = await fetch(new URL(path, base), {
		redirect: 'manual',
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		headers: { 'Cache-Control': 'no-cache' }
	});
	const body = await response.text();
	if (response.status !== 200) throw new Error(`GET ${path} returned HTTP ${response.status}`);
	return { type: response.headers.get('content-type') ?? '', body, headers: response.headers };
}

/** One pass over the checks; throws on the first that fails. */
export async function checkOnce(baseUrl: string, options: SmokeOptions = {}): Promise<void> {
	const base = new URL(baseUrl);
	if (base.username || base.password) throw new Error('smoke URL must not carry credentials');

	const health = await get(base, '/healthz');
	if (health.body.trim() !== 'ok') throw new Error('GET /healthz did not answer "ok"');

	const shell = await get(base, '/');
	if (!shell.type.startsWith('text/html') || !shell.body.includes('<div id="root">')) {
		throw new Error('GET / did not return the Alberto app shell');
	}
	if (shell.headers.get('content-security-policy') !== CONTENT_SECURITY_POLICY) {
		throw new Error('GET / is missing the expected Content-Security-Policy');
	}
	// A provider proxy may replace DENY with SAMEORIGIN; the policy above still forbids all framing.
	if (!['DENY', 'SAMEORIGIN'].includes((shell.headers.get('x-frame-options') ?? '').toUpperCase())) {
		throw new Error('GET / is missing X-Frame-Options');
	}
	if (shell.headers.get('x-content-type-options') !== 'nosniff' || shell.headers.get('referrer-policy') !== 'strict-origin-when-cross-origin') {
		throw new Error('GET / is missing X-Content-Type-Options or Referrer-Policy');
	}

	const entry = /<script[^>]+type="module"[^>]+src="(\/assets\/[^"]+\.js)"/.exec(shell.body)?.[1];
	if (!entry) throw new Error('GET / does not reference an entry script under /assets/');
	const script = await get(base, entry);
	if (!script.type.includes('javascript') || script.body.length === 0) throw new Error(`GET ${entry} did not return JavaScript`);

	let marker: { release?: unknown; env?: unknown };
	try {
		marker = JSON.parse((await get(base, '/release.json')).body) as typeof marker;
	} catch (error) {
		throw new Error('GET /release.json did not return the release marker', { cause: error });
	}
	if (options.expectedEnv !== undefined && marker.env !== options.expectedEnv) {
		throw new Error(`the site serves the ${String(marker.env)} build, expected ${options.expectedEnv}`);
	}
	if (options.expectedRelease !== undefined && marker.release !== options.expectedRelease) {
		throw new Error(`the site serves release ${String(marker.release)}, expected ${options.expectedRelease}`);
	}
}

/** Retry until every check passes, for a container or route that is still coming up. */
export async function smoke(baseUrl: string, options: SmokeOptions = {}): Promise<void> {
	const attempts = options.attempts ?? 30;
	const delayMs = options.delayMs ?? 10_000;
	const log = options.log ?? ((message: string) => console.log(message));
	let last: unknown;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		try {
			await checkOnce(baseUrl, options);
			log(`smoke: ${baseUrl} serves Alberto (attempt ${attempt})`);
			return;
		} catch (error) {
			last = error;
			log(`smoke: attempt ${attempt}/${attempts} failed: ${error instanceof Error ? error.message : String(error)}`);
			if (attempt < attempts) await Bun.sleep(delayMs);
		}
	}
	throw new Error(`${baseUrl} did not pass the smoke checks after ${attempts} attempts`, { cause: last });
}

if (import.meta.main) {
	const [url, attempts, delayMs] = process.argv.slice(2);
	if (!url) {
		console.error('usage: bun smoke.ts <base-url> [attempts] [delay-ms]');
		process.exit(2);
	}
	try {
		await smoke(url, {
			expectedRelease: process.env.EXPECTED_RELEASE?.trim() || undefined,
			expectedEnv: process.env.EXPECTED_ENV?.trim() || undefined,
			attempts: attempts ? Number(attempts) : undefined,
			delayMs: delayMs ? Number(delayMs) : undefined
		});
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
