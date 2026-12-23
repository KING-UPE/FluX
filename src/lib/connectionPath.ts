/**
 * How files reach the other device:
 *  - local:    straight across the network both devices are on, no internet data
 *  - internet: straight to the other device, over the internet
 *  - relay:    over the internet through a TURN server, usually slower
 */
export type ConnectionPath = 'local' | 'internet' | 'relay';

/** The parts of a WebRTC candidate report used here. TypeScript has no type for it. */
export interface CandidateStats {
  id?: string;
  type?: string;
  candidateType?: string;
  address?: string | null;
  /** What older browsers call `address`. */
  ip?: string | null;
}

interface PairStats {
  id: string;
  type: string;
  state?: string;
  nominated?: boolean;
  /** Firefox only. */
  selected?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
}

const addressOf = (candidate: CandidateStats) => candidate.address ?? candidate.ip ?? '';

/** Addresses that only work inside one network. */
function isPrivateAddress(address: string): boolean {
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)
    || /^(::1$|fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:)/i.test(address);
}

/** The first half of an IPv6 address, which all devices in one home share. */
function ipv6Network(address: string): string | null {
  if (!address.includes(':')) return null;
  const [head, tail] = address.toLowerCase().split('%')[0].split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  return [...start, ...Array<string>(zeros).fill('0'), ...end]
    .slice(0, 4)
    .map(part => parseInt(part, 16).toString(16))
    .join(':');
}

export function classifyPath(
  local: CandidateStats,
  remote: CandidateStats,
  ownAddresses: string[] = [],
): ConnectionPath {
  if (local.candidateType === 'relay' || remote.candidateType === 'relay') return 'relay';

  const address = addressOf(remote);
  if (address && !address.endsWith('.local')) {
    if (isPrivateAddress(address)) return 'local';
    // IPv6 devices use public addresses even between two rooms of one house.
    const network = ipv6Network(address);
    return network && ownAddresses.some(own => ipv6Network(own) === network) ? 'local' : 'internet';
  }

  // Browsers hide the addresses of nearby devices. A "host" on either end means
  // no router translated the traffic on the way, so it never left the network.
  return remote.candidateType === 'host' || local.candidateType === 'host' ? 'local' : 'internet';
}

/** Find the path in use, or null while the browser has not settled on one. */
export function readPath(report: Iterable<[string, unknown]>): ConnectionPath | null {
  const stats = new Map(report);
  const all = [...stats.values()] as Array<PairStats & CandidateStats & { selectedCandidatePairId?: string }>;

  const selectedId = all.find(s => s.type === 'transport' && s.selectedCandidatePairId)?.selectedCandidatePairId;
  const pairs = all.filter(s => s.type === 'candidate-pair');
  const pair = pairs.find(p => p.id === selectedId)
    ?? pairs.find(p => p.selected)
    ?? pairs.find(p => p.nominated && p.state === 'succeeded');
  if (!pair) return null;

  const local = stats.get(pair.localCandidateId ?? '') as CandidateStats | undefined;
  const remote = stats.get(pair.remoteCandidateId ?? '') as CandidateStats | undefined;
  if (!local || !remote) return null;

  const ownAddresses = all.filter(s => s.type === 'local-candidate').map(addressOf).filter(Boolean);
  return classifyPath(local, remote, ownAddresses);
}
