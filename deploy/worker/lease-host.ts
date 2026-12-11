// Checks that a URL is the hostname Fred gives to one lease, and prints that hostname. It is the
// last guard before a public hostname is pointed somewhere: the Worker is only ever given the
// hostname of the lease the deploy selected and verified.
//
//   bun lease-host.ts <staging|production> <lease URL> <lease UUID>
//
// Fred derives a lease's hostname from the lease UUID and the service name (fred,
// internal/backend/docker/ingress.go, ComputeSubdomain): the first label ends in the first seven
// hex digits of sha256("<uuid>/<service>/<instance>"). What comes before the hash depends on the
// lease's shape (service name, instance number) and is not checked: the hash is what ties the
// hostname to the lease, and nobody can choose it.
import { createHash } from 'node:crypto';

/** The lease service names of deploy/lease/lease.ts. */
export const SERVICES = { staging: 'alberto-staging', production: 'alberto' } as const;
export type Deployment = keyof typeof SERVICES;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hash7 = (leaseUuid: string, service: string) => createHash('sha256').update(`${leaseUuid}/${service}/0`).digest('hex').slice(0, 7);

/**
 * The hashes the first instance of the lease can have: with the deployment's service name, which
 * is what the deploy creates, or for a lease made by hand from a flat manifest and then pinned,
 * which Fred serves as service "app" (and served with no service name before that).
 */
export function leaseHashes(deployment: Deployment, leaseUuid: string): string[] {
	return [SERVICES[deployment], 'app', ''].map((service) => hash7(leaseUuid, service));
}

/** Returns the hostname of leaseUrl, or throws when it is not that lease's hostname on manifest0.net. */
export function leaseHost(deployment: Deployment, leaseUrl: string, leaseUuid: string): string {
	if (!UUID.test(leaseUuid)) throw new Error(`'${leaseUuid}' is not a lease UUID`);
	let url: URL;
	try {
		url = new URL(leaseUrl);
	} catch {
		throw new Error(`'${leaseUrl}' is not a URL`);
	}
	const bare = url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' && url.pathname === '/' && url.search === '' && url.hash === '';
	if (!bare || (leaseUrl !== `https://${url.hostname}` && leaseUrl !== `https://${url.hostname}/`)) throw new Error(`'${leaseUrl}' is not a plain https://<hostname> URL`);
	// <hash>, <service>-<hash>, or with an instance number, <service>-0-<hash>.
	const match = /^(?:[a-z0-9-]+-)?([0-9a-f]{7})\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.manifest0\.net$/.exec(url.hostname);
	if (!match) throw new Error(`'${url.hostname}' is not a lease hostname under manifest0.net`);
	if (!leaseHashes(deployment, leaseUuid).includes(match[1] ?? '')) {
		throw new Error(`'${url.hostname}' is not the hostname of ${deployment} lease ${leaseUuid}`);
	}
	return url.hostname;
}

if (import.meta.main) {
	const [deployment, leaseUrl, leaseUuid] = process.argv.slice(2);
	try {
		if (!deployment || !(deployment in SERVICES) || !leaseUrl || !leaseUuid) throw new Error('usage: bun lease-host.ts <staging|production> <lease URL> <lease UUID>');
		console.log(leaseHost(deployment as Deployment, leaseUrl, leaseUuid));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
