import { BlockList, isIP } from 'node:net'

/**
 * Cloudflare's published ranges, from https://www.cloudflare.com/ips/ (read 2026-12-24; the page was last updated 2023-09-28).
 * The copy can go out of date, so a miss only means "not known to be Cloudflare". Callers must stay usable for visitors when that is wrong.
 */
const CLOUDFLARE_RANGES = [
	'103.21.244.0/22',
	'103.22.200.0/22',
	'103.31.4.0/22',
	'104.16.0.0/13',
	'104.24.0.0/14',
	'108.162.192.0/18',
	'131.0.72.0/22',
	'141.101.64.0/18',
	'162.158.0.0/15',
	'172.64.0.0/13',
	'173.245.48.0/20',
	'188.114.96.0/20',
	'190.93.240.0/20',
	'197.234.240.0/22',
	'198.41.128.0/17',
	'2400:cb00::/32',
	'2606:4700::/32',
	'2803:f800::/32',
	'2405:b500::/32',
	'2405:8100::/32',
	'2a06:98c0::/29',
	'2c0f:f248::/32',
]

const ranges = new BlockList()
for (const cidr of CLOUDFLARE_RANGES) {
	const [network, prefix] = cidr.split('/') as [string, string]
	ranges.addSubnet(network, Number(prefix), isIP(network) === 6 ? 'ipv6' : 'ipv4')
}

export function isCloudflareIp(ip: string): boolean {
	const version = isIP(ip)
	return version !== 0 && ranges.check(ip, version === 6 ? 'ipv6' : 'ipv4')
}
