const OCTET = /^(0|[1-9][0-9]*)$/;

/**
 * Network address of an IPv4 literal, or null when the input is not one.
 *
 * This never guesses. IPv6, hostnames, addresses with a port, octets with a
 * leading zero and out-of-range octets all return null, because a wrong subnet
 * silently relates machines that are not neighbours and the topology then lies
 * about the network.
 */
export function inferIpv4Subnet(
  address: string | null | undefined,
  prefix = 24,
): string | null {
  if (typeof address !== 'string') return null;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;

  const parts = address.trim().split('.');
  if (parts.length !== 4) return null;

  const octets: number[] = [];
  for (const part of parts) {
    if (!OCTET.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }

  const raw = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (raw & mask) >>> 0;

  const networkAddress = [
    (network >>> 24) & 0xff,
    (network >>> 16) & 0xff,
    (network >>> 8) & 0xff,
    network & 0xff,
  ].join('.');
  return `${networkAddress}/${prefix}`;
}
