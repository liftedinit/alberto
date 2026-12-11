import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { leaseHost } from './lease-host';

// The live staging lease and the hostname its provider gave it.
const UUID = '01a25c79-eff0-7097-8935-4311a72cf5b4';
const HOST = 'alberto-staging-65b781e.barney11.testnet.manifest0.net';
const OTHER = '019e6a0d-e141-7000-9e79-e94ac1bd333e';
const hash7 = (service: string) => createHash('sha256').update(`${UUID}/${service}/0`).digest('hex').slice(0, 7);

describe('the lease hostname check', () => {
	test('accepts the hostname Fred derives from the lease and its service', () => {
		expect(leaseHost('staging', `https://${HOST}`, UUID)).toBe(HOST);
		expect(leaseHost('staging', `https://${HOST}/`, UUID)).toBe(HOST);
		expect(leaseHost('production', `https://alberto-${hash7('alberto')}.barney8.manifest0.net`, UUID)).toBe(`alberto-${hash7('alberto')}.barney8.manifest0.net`);
	});

	test('accepts a pinned lease made from a flat manifest, with or without the "app" service', () => {
		expect(leaseHost('production', `https://app-${hash7('app')}.barney8.manifest0.net`, UUID)).toBe(`app-${hash7('app')}.barney8.manifest0.net`);
		expect(leaseHost('production', `https://${hash7('')}.barney8.manifest0.net`, UUID)).toBe(`${hash7('')}.barney8.manifest0.net`);
	});

	test('accepts the first instance of a pinned lease with several', () => {
		// Fred puts the instance number before the hash; the hash is the same.
		for (const label of [`alberto-0-${hash7('alberto')}`, `app-0-${hash7('app')}`, `0-${hash7('')}`]) {
			expect(leaseHost('production', `https://${label}.barney8.manifest0.net`, UUID)).toBe(`${label}.barney8.manifest0.net`);
		}
	});

	test('refuses the hostname of another lease or of the other deployment', () => {
		expect(() => leaseHost('staging', `https://${HOST}`, OTHER)).toThrow('is not the hostname of staging lease');
		// The staging lease's hostname is never production's, even for the same lease UUID.
		expect(() => leaseHost('production', `https://${HOST}`, UUID)).toThrow('is not the hostname of production lease');
		expect(() => leaseHost('staging', 'https://alberto-staging-0000000.barney11.testnet.manifest0.net', UUID)).toThrow('is not the hostname');
	});

	test('refuses anything that is not a plain HTTPS lease URL under manifest0.net', () => {
		const refused = (url: string) => expect(() => leaseHost('staging', url, UUID)).toThrow();
		refused(`http://${HOST}`);
		refused(`https://${HOST}:8443`);
		refused(`https://${HOST}/path`);
		refused(`https://${HOST}?x=1`);
		refused(`https://user@${HOST}`);
		refused(`https://${HOST}.example.com`);
		refused(`https://alberto-staging-65b781e.manifest0.net`); // no provider label
		refused('https://alberto-staging-65b781e.barney11.testnet.manifest0.net.');
		refused(`https://${HOST.toUpperCase()}`);
		refused(HOST);
		refused('');
		expect(() => leaseHost('staging', `https://${HOST}`, 'not-a-uuid')).toThrow('is not a lease UUID');
		expect(() => leaseHost('staging', `https://${HOST}`, '')).toThrow('is not a lease UUID');
	});
});
