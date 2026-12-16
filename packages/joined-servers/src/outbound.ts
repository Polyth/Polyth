// Where this server may connect when a person types another server's address.
// The address is chosen by a signed-in person and fetched by THIS server, so
// every connection is vetted here: the name is resolved by us, the answer is
// classified, and the socket is pinned to the vetted IP (the `lookup` runs on
// every connect, so a DNS answer that changes later is checked again).
//
//   refused for everyone   link-local (169.254/16, fe80::/10, metadata), unspecified,
//                          multicast, reserved, cloud-metadata names
//   instance owner only    loopback, 10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7
//   everyone               public addresses
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";

export type AddressClass = "public" | "private" | "loopback" | "refused";

export interface OutboundPolicy {
  /** Loopback and private ranges: only the instance owner may reach them. */
  readonly allowPrivate: boolean;
}

const METADATA_NAMES = new Set(["metadata.google.internal", "metadata", "instance-data", "instance-data.ec2.internal"]);
// 100.100.100.200 (Alibaba) sits inside 100.64/10; fd00:ec2::254 inside fc00::/7.
const METADATA_V4 = new Set(["169.254.169.254", "100.100.100.200", "192.0.0.192"]);

const refusal = (status: number, code: string, message: string): Error =>
  Object.assign(new Error(message), { status, code });

export const FORBIDDEN_ADDRESS = refusal(403, "address-forbidden", "That address cannot be used to join a server.");
export const PRIVATE_NOT_ALLOWED = (): Error =>
  refusal(403, "address-private-forbidden", "Only the owner of this server can join a server on a private or local network.");

function v4Octets(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

/** Expands an IPv6 text form into 8 groups; null when malformed. */
function v6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0]!;
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const o = v4Octets(dotted[2]!);
    if (!o) return null;
    text = `${dotted[1]}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return groups.length === 8 && groups.every((g) => g >= 0) ? groups : null;
}

function classifyV4(o: number[]): AddressClass {
  const [a, b, c] = o as [number, number, number, number];
  if (METADATA_V4.has(o.join("."))) return "refused";
  if (a === 0) return "refused"; // unspecified / "this network"
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "refused"; // link-local, cloud metadata
  if (a >= 224) return "refused"; // multicast, reserved, broadcast
  if (a === 192 && b === 0 && c === 0) return "refused"; // IETF protocol assignments
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return "private";
  return "public";
}

/** Classifies one IP literal. Anything unparseable is refused. */
export function classifyAddress(ip: string): AddressClass {
  const kind = isIP(ip);
  if (kind === 4) {
    const o = v4Octets(ip);
    return o ? classifyV4(o) : "refused";
  }
  if (kind !== 6) return "refused";
  const g = v6Groups(ip);
  if (!g) return "refused";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const embedded = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];
  if (g.every((x) => x === 0)) return "refused";
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g7 === 1 && g5 === 0 && g6 === 0) return "loopback";
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96): judged by the IPv4 inside.
  if ((g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff)
    || (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0)) {
    return classifyV4(embedded(g6, g7));
  }
  if ((g0 & 0xffc0) === 0xfe80) return "refused"; // fe80::/10 link-local
  if ((g0 & 0xff00) === 0xff00) return "refused"; // multicast
  if (g0 === 0xfd00 && g1 === 0x0ec2 && g7 === 0x254) return "refused"; // AWS IPv6 metadata
  if ((g0 & 0xfe00) === 0xfc00) return "private"; // fc00::/7
  return "public";
}

/** Throws unless a connection to this class is allowed for the policy. */
export function assertAllowed(cls: AddressClass, policy: OutboundPolicy): void {
  if (cls === "refused") throw FORBIDDEN_ADDRESS;
  if (cls !== "public" && !policy.allowPrivate) throw PRIVATE_NOT_ALLOWED();
}

/** The host part of a URL hostname without IPv6 brackets. */
export const bareHost = (hostname: string): string => hostname.replace(/^\[|\]$/g, "");

/** Vets a host that is an IP literal or a metadata name, without any DNS. */
export function vetLiteralHost(hostname: string, policy: OutboundPolicy): void {
  const host = bareHost(hostname).toLowerCase();
  if (METADATA_NAMES.has(host)) throw FORBIDDEN_ADDRESS;
  if (isIP(host)) assertAllowed(classifyAddress(host), policy);
}

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
  });

/** Resolves a hostname and returns the first vetted address. EVERY answer must
 *  be allowed, so a name that also points at a refused address is refused. */
export async function resolveVetted(hostname: string, policy: OutboundPolicy, resolver: Resolver = systemResolver): Promise<{ address: string; family: number }> {
  const host = bareHost(hostname);
  vetLiteralHost(host, policy);
  if (isIP(host)) return { address: host, family: isIP(host) };
  let answers: Array<{ address: string; family: number }>;
  try {
    answers = await resolver(host);
  } catch {
    throw refusal(502, "address-unreachable", "That address could not be found.");
  }
  if (!answers.length) throw refusal(502, "address-unreachable", "That address could not be found.");
  for (const answer of answers) assertAllowed(classifyAddress(answer.address), policy);
  return answers[0]!;
}

type LookupCallback = (error: Error | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

/** The `lookup` option for http(s).request and `ws`: vets on every connect. */
export function pinnedLookup(policy: OutboundPolicy, resolver?: Resolver) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    const wantsAll = typeof options === "object" && options?.all === true;
    resolveVetted(hostname, policy, resolver).then(
      (answer) => (wantsAll ? callback(null, [answer]) : callback(null, answer.address, answer.family)),
      (error: Error) => callback(error, ""),
    );
  };
}
