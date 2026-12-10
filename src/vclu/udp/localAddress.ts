/**
 * Our IPv4 address towards a peer (port of clu_net_if_for / clu_net_local_ip in main/clu_net.c):
 * that of the first interface whose subnet holds the peer, else the default address. Answers carry
 * it (resp:<ip>:…, resp_reset:<ip>), and OM addresses the CLU by it afterwards.
 */
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export function localAddressTowards(
  peerAddress: string,
  defaultAddress: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
  const peer = ipv4ToNumber(peerAddress);
  if (peer === null || peer === 0) return defaultAddress;
  for (const addresses of Object.values(interfaces)) {
    for (const addressInfo of addresses ?? []) {
      if (addressInfo.family !== 'IPv4') continue;
      const address = ipv4ToNumber(addressInfo.address);
      const netmask = ipv4ToNumber(addressInfo.netmask);
      if (address !== null && address !== 0 && netmask !== null && ((address ^ peer) & netmask) === 0) {
        return addressInfo.address;
      }
    }
  }
  return defaultAddress;
}

function ipv4ToNumber(address: string): number | null {
  const octets = address.split('.');
  if (octets.length !== 4 || !octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)) return null;
  return octets.reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}
