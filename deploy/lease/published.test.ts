import { describe, expect, test } from 'bun:test';
import { decide, parseRecord, tagDigest, type Expected, type ImageRecord } from './published';

const COMMIT = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const OTHER = `sha256:${'c'.repeat(64)}`;
const EXPECTED: Expected = { repository: 'ghcr.io/liftedinit/alberto', tag: '1.2.3', commit: COMMIT, runId: '777' };
const RECORD: ImageRecord = { image: `ghcr.io/liftedinit/alberto@${DIGEST}`, release: `${COMMIT}-777-1`, commit: COMMIT, tag: '1.2.3' };
const CREDENTIALS = { username: 'runner', token: 'secret' };

type Registry = { grant?: number; manifest: number; digest?: string; codes?: string[] };

function registry(options: Registry) {
	const requests: { url: string; authorization: string | null }[] = [];
	const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		requests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
		if (url.startsWith('https://ghcr.io/token?')) {
			if (options.grant && options.grant !== 200) return Response.json({ errors: [{ code: 'DENIED' }] }, { status: options.grant });
			return Response.json({ token: 'bearer-1' });
		}
		if (options.manifest === 200) return new Response('{}', { headers: options.digest ? { 'docker-content-digest': options.digest } : {} });
		return Response.json({ errors: (options.codes ?? []).map((code) => ({ code })) }, { status: options.manifest });
	}) as typeof fetch;
	return { requests, fetcher };
}

describe('the registry lookup', () => {
	test('returns the digest the tag holds, asking with the given credentials', async () => {
		const { requests, fetcher } = registry({ manifest: 200, digest: DIGEST });
		expect(await tagDigest('ghcr.io/liftedinit/alberto', '1.2.3', CREDENTIALS, fetcher)).toBe(DIGEST);
		expect(requests.map((r) => r.url)).toEqual([
			'https://ghcr.io/token?service=ghcr.io&scope=repository%3Aliftedinit%2Falberto%3Apull',
			'https://ghcr.io/v2/liftedinit/alberto/manifests/1.2.3'
		]);
		expect(requests[0]?.authorization).toBe(`Basic ${Buffer.from('runner:secret').toString('base64')}`);
		expect(requests[1]?.authorization).toBe('Bearer bearer-1');
	});

	test('reports a tag as absent only when the registry says so', async () => {
		for (const codes of [['MANIFEST_UNKNOWN'], ['NAME_UNKNOWN']]) {
			expect(await tagDigest('ghcr.io/liftedinit/alberto', '1.2.3', CREDENTIALS, registry({ manifest: 404, codes }).fetcher)).toBeUndefined();
		}
	});

	test('fails on anything that is not a clear answer', async () => {
		const lookup = (options: Registry) => tagDigest('ghcr.io/liftedinit/alberto', '1.2.3', CREDENTIALS, registry(options).fetcher);
		await expect(lookup({ manifest: 503 })).rejects.toThrow('HTTP 503');
		await expect(lookup({ manifest: 429 })).rejects.toThrow('whether the tag exists is unknown');
		await expect(lookup({ manifest: 401, codes: ['UNAUTHORIZED'] })).rejects.toThrow('HTTP 401');
		// A 404 from something in between, or for another reason, is not "the tag is absent".
		await expect(lookup({ manifest: 404 })).rejects.toThrow('HTTP 404');
		await expect(lookup({ manifest: 404, codes: ['MANIFEST_UNKNOWN', 'DENIED'] })).rejects.toThrow('HTTP 404');
		await expect(lookup({ manifest: 200 })).rejects.toThrow('without a digest');
		await expect(lookup({ manifest: 200, digest: 'sha256:short' })).rejects.toThrow('without a digest');
		await expect(lookup({ grant: 403, manifest: 200, digest: DIGEST })).rejects.toThrow('did not grant read access');
		const down = (async () => {
			throw new TypeError('fetch failed');
		}) as unknown as typeof fetch;
		await expect(tagDigest('ghcr.io/liftedinit/alberto', '1.2.3', CREDENTIALS, down)).rejects.toThrow('fetch failed');
	});

	test('refuses another registry and a malformed tag before any request', async () => {
		const { requests, fetcher } = registry({ manifest: 200, digest: DIGEST });
		await expect(tagDigest('docker.io/liftedinit/alberto', '1.2.3', CREDENTIALS, fetcher)).rejects.toThrow('not a ghcr.io repository');
		await expect(tagDigest('ghcr.io/liftedinit/alberto', '../x', CREDENTIALS, fetcher)).rejects.toThrow('not an image tag');
		expect(requests).toHaveLength(0);
	});
});

describe('the record of an earlier attempt', () => {
	test('is accepted when it describes this tag, commit and run', () => {
		expect(parseRecord(JSON.stringify(RECORD), EXPECTED)).toEqual(RECORD);
		expect(parseRecord(JSON.stringify({ ...RECORD, release: `${COMMIT}-777-3` }), EXPECTED).release).toBe(`${COMMIT}-777-3`);
	});

	test('is refused otherwise', () => {
		const refused = (record: unknown) => expect(() => parseRecord(typeof record === 'string' ? record : JSON.stringify(record), EXPECTED)).toThrow();
		refused('not json');
		refused(null);
		refused({ ...RECORD, image: `ghcr.io/liftedinit/alberto-staging@${DIGEST}` });
		refused({ ...RECORD, image: 'ghcr.io/liftedinit/alberto:1.2.3' });
		refused({ ...RECORD, image: `ghcr.io/liftedinit/alberto@${DIGEST}0` });
		refused({ ...RECORD, commit: 'd'.repeat(40) });
		refused({ ...RECORD, tag: '1.2.4' });
		refused({ ...RECORD, release: `${COMMIT}-778-1` }); // another run
		refused({ ...RECORD, release: undefined });
	});
});

describe('the decision', () => {
	test('builds only when nothing was recorded and the tag is absent', () => {
		expect(decide(undefined, undefined, EXPECTED)).toEqual({ action: 'build' });
	});

	test('reuses the recorded image while the tag still holds it', () => {
		expect(decide(RECORD, DIGEST, EXPECTED)).toEqual({ action: 'reuse', image: RECORD.image, release: RECORD.release });
	});

	test('stops on an image this run has no record of, whatever it says about itself', () => {
		expect(() => decide(undefined, DIGEST, EXPECTED)).toThrow('no record of publishing');
	});

	test('stops when the tag was moved or removed after this run published it', () => {
		expect(() => decide(RECORD, OTHER, EXPECTED)).toThrow('it was moved');
		expect(() => decide(RECORD, undefined, EXPECTED)).toThrow('no longer has that tag');
	});
});
