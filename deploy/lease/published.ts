// Decides, for a version tag that must never move, whether to build the image or to use the one
// an earlier attempt of this workflow run already published. Needs no dependency.
//
//   bun deploy/lease/published.ts
//
// It never trusts what an image says about itself: labels are written by whoever pushed it. The
// only image it reuses is the digest this run recorded when it pushed (RECORD_FILE, kept as a
// workflow artifact, which only this run's jobs can write), and only while the tag still holds
// that digest. Anything it cannot establish stops the release:
//
//   record   tag in the registry       result
//   none     absent                    build
//   none     present                   stop: not published by this run
//   valid    present, same digest      reuse
//   valid    present, another digest   stop: the tag was moved
//   valid    absent                    stop: the image was removed
//   invalid  any                       stop
//   any      lookup failed             stop
//
// Environment:
//   IMAGE_REPOSITORY  ghcr.io/<owner>/<name>
//   IMAGE_TAG         the version tag
//   REGISTRY_USER, REGISTRY_TOKEN  credentials for the lookup
//   RECORD_FILE       where the record of an earlier attempt is, when there is one
//   GITHUB_SHA, GITHUB_RUN_ID      the record must be this commit's and this run's
import { appendFile, readFile } from 'node:fs/promises';

const REGISTRY = 'ghcr.io';
/** An index or a single manifest: whichever the tag points to, its digest is what a pull by tag resolves. */
const ACCEPT = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type Credentials = Readonly<{ username: string; token: string }>;
export type ImageRecord = Readonly<{ image: string; release: string; commit: string; tag: string }>;
export type Expected = Readonly<{ repository: string; tag: string; commit: string; runId: string }>;
export type Decision = Readonly<{ action: 'build' } | { action: 'reuse'; image: string; release: string }>;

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

/** Throws unless the text is a record this run wrote for this tag and commit. */
export function parseRecord(text: string, expected: Expected): ImageRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error('the record of the earlier attempt is not JSON');
	}
	const record = parsed as Partial<ImageRecord> | null;
	const prefix = `${expected.repository}@`;
	const ok =
		record !== null &&
		typeof record === 'object' &&
		typeof record.image === 'string' &&
		record.image.startsWith(prefix) &&
		DIGEST.test(record.image.slice(prefix.length)) &&
		record.commit === expected.commit &&
		record.tag === expected.tag &&
		typeof record.release === 'string' &&
		new RegExp(`^${expected.commit}-${expected.runId}-[0-9]+$`).test(record.release);
	if (!ok) throw new Error(`the record of the earlier attempt does not describe ${expected.repository}:${expected.tag} at ${expected.commit} from this run`);
	return record as ImageRecord;
}

/** See the table at the top of this file. */
export function decide(record: ImageRecord | undefined, published: string | undefined, expected: Expected): Decision {
	const ref = `${expected.repository}:${expected.tag}`;
	const remedy = 'A version tag is never moved: tag a new patch release, or remove that image version from the registry and run this again (docs/deployment/fred.md, Operations)';
	if (!record) {
		if (published === undefined) return { action: 'build' };
		throw new Error(`${ref} already holds an image (${published}) that this workflow run has no record of publishing, so it was neither rebuilt nor deployed. ${remedy}`);
	}
	if (published === undefined) throw new Error(`this run published ${record.image} as ${ref}, and the registry no longer has that tag. ${remedy}`);
	if (`${expected.repository}@${published}` !== record.image) {
		throw new Error(`this run published ${record.image} as ${ref}, and the tag now holds ${published}: it was moved. Nothing was deployed. ${remedy}`);
	}
	return { action: 'reuse', image: record.image, release: record.release };
}

if (import.meta.main) {
	const env = (name: string) => {
		const value = process.env[name]?.trim();
		if (!value) throw new Error(`${name} is not set`);
		return value;
	};
	try {
		const expected: Expected = { repository: env('IMAGE_REPOSITORY'), tag: env('IMAGE_TAG'), commit: env('GITHUB_SHA'), runId: env('GITHUB_RUN_ID') };
		const recordFile = process.env.RECORD_FILE?.trim();
		const text = recordFile ? await readFile(recordFile, 'utf8').catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? undefined : Promise.reject(error))) : undefined;
		const record = text === undefined ? undefined : parseRecord(text, expected);
		const published = await tagDigest(expected.repository, expected.tag, { username: env('REGISTRY_USER'), token: env('REGISTRY_TOKEN') });
		const decision = decide(record, published, expected);
		const ref = `${expected.repository}:${expected.tag}`;
		if (decision.action === 'build') {
			console.log(`[published] ${ref} is not in the registry: building it`);
		} else {
			console.log(`[published] ${ref} still holds ${decision.image}, which this run published as release ${decision.release}: using it`);
			if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `reused=true\nimage=${decision.image}\nrelease=${decision.release}\n`);
			if (process.env.GITHUB_STEP_SUMMARY) {
				await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Image\n\nReused \`${decision.image}\`, release \`${decision.release}\`: an earlier attempt of this run published it as \`${ref}\`.\n`);
			}
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.log(`::error title=Published image::${message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`);
		process.exit(1);
	}
}
