// Checks that a version tag is not in the registry yet, so that a release publishes each version
// once. Needs no dependency.
//
//   bun deploy/lease/published.ts
//
// Succeeds only when the registry says the tag does not exist. A tag that exists, and any answer
// that leaves it unknown (an outage, a refused token), stops the release before it builds: an
// image pushed then would replace the one under a tag that may already be deployed. The registry
// has no "create only if absent", so this narrows that window; it does not close it.
//
// Environment:
//   IMAGE_REPOSITORY  ghcr.io/<owner>/<name>
//   IMAGE_TAG         the version tag
//   REGISTRY_USER, REGISTRY_TOKEN  credentials for the lookup
const REGISTRY = 'ghcr.io';
/** An index or a single manifest: whichever the tag points to. */
const ACCEPT = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type Credentials = Readonly<{ username: string; token: string }>;

function pathOf(repository: string): string {
	const prefix = `${REGISTRY}/`;
	const path = repository.startsWith(prefix) ? repository.slice(prefix.length) : '';
	if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/.test(path)) throw new Error(`'${repository}' is not a ${REGISTRY} repository`);
	return path;
}

/**
 * The digest the tag holds, or undefined when the registry says the tag does not exist. Every
 * other answer throws: an outage must not read as "nothing is published".
 */
export async function tagDigest(repository: string, tag: string, credentials: Credentials, fetcher: typeof fetch = fetch): Promise<string | undefined> {
	const path = pathOf(repository);
	if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag)) throw new Error(`'${tag}' is not an image tag`);
	const signal = () => AbortSignal.timeout(30_000);
	const basic = Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64');
	const grant = await fetcher(`https://${REGISTRY}/token?service=${REGISTRY}&scope=${encodeURIComponent(`repository:${path}:pull`)}`, {
		headers: { authorization: `Basic ${basic}`, accept: 'application/json' },
		signal: signal()
	});
	const bearer = grant.status === 200 ? ((await grant.json().catch(() => ({}))) as { token?: unknown }).token : undefined;
	if (typeof bearer !== 'string' || bearer === '') throw new Error(`${REGISTRY} did not grant read access to ${path} (HTTP ${grant.status})`);

	const response = await fetcher(`https://${REGISTRY}/v2/${path}/manifests/${tag}`, {
		headers: { authorization: `Bearer ${bearer}`, accept: ACCEPT },
		signal: signal()
	});
	if (response.status === 200) {
		const digest = response.headers.get('docker-content-digest') ?? '';
		if (!DIGEST.test(digest)) throw new Error(`${REGISTRY} answered for ${path}:${tag} without a digest`);
		return digest;
	}
	if (response.status === 404) {
		const body = (await response.json().catch(() => ({}))) as { errors?: { code?: string }[] };
		const codes = (body.errors ?? []).map((e) => e.code);
		if (codes.length > 0 && codes.every((code) => code === 'MANIFEST_UNKNOWN' || code === 'NAME_UNKNOWN')) return undefined;
	}
	throw new Error(`${REGISTRY} answered HTTP ${response.status} for ${path}:${tag}; whether the tag exists is unknown`);
}

if (import.meta.main) {
	const env = (name: string) => {
		const value = process.env[name]?.trim();
		if (!value) throw new Error(`${name} is not set`);
		return value;
	};
	try {
		const ref = `${env('IMAGE_REPOSITORY')}:${env('IMAGE_TAG')}`;
		const published = await tagDigest(env('IMAGE_REPOSITORY'), env('IMAGE_TAG'), { username: env('REGISTRY_USER'), token: env('REGISTRY_TOKEN') });
		if (published !== undefined) {
			throw new Error(
				`${ref} is already published (${published}), and a version is published once. If only the deploy failed, use "Re-run failed jobs": it deploys that image. ` +
					'Otherwise tag a new patch release (docs/deployment/fred.md, What a release tag does).'
			);
		}
		console.log(`[published] ${ref} is not in the registry yet`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.log(`::error title=Published image::${message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`);
		process.exit(1);
	}
}
