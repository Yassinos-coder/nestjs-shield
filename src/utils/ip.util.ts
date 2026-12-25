import * as ipaddr from 'ipaddr.js';
import { isIP } from 'node:net';
import type { AnyRequest, TrustProxyOption } from '../shield.types';

const CLOUDFLARE_HEADER = 'cf-connecting-ip';
const PRIVATE_RANGES = new Set(['private', 'loopback', 'uniqueLocal', 'linkLocal', 'carrierGradeNat', 'unspecified']);

export class IpUtil {
  private static readonly ranges = new WeakMap<string[], ReturnType<typeof ipaddr.parseCIDR>[]>();

  /** Compile immutable rule snapshots once, including newly loaded lists. */
  static compile(cidrs: string[]): ReturnType<typeof ipaddr.parseCIDR>[] {
    const cached = IpUtil.ranges.get(cidrs);
    if (cached) return cached;
    const ranges = cidrs.map(cidr => ipaddr.parseCIDR(cidr));
    IpUtil.ranges.set(cidrs, ranges);
    return ranges;
  }

  static resolve(req: AnyRequest, trustProxy: TrustProxyOption = false, ipHeader?: string, trustedProxies?: string[]): string {
    const peer = req.socket?.remoteAddress || req.connection?.remoteAddress;
    const direct = IpUtil.normalize(peer || (trustedProxies ? undefined : req.ip) || '0.0.0.0');
    if (trustedProxies && (!peer || !IpUtil.matches(direct, [], trustedProxies))) return direct;
    const fromHeader = IpUtil.validHeader(req, ipHeader);
    if (fromHeader) return fromHeader;
    if (trustProxy === 'cloudflare') return IpUtil.validHeader(req, CLOUDFLARE_HEADER) ?? direct;
    if (typeof trustProxy !== 'number' || !Number.isSafeInteger(trustProxy) || trustProxy < 1) return direct;

    const parts = String(req.headers['x-forwarded-for'] ?? '').split(',');
    let address = direct;
    for (let i = 1; i <= Math.min(parts.length, trustProxy); i++) {
      if (trustedProxies && !IpUtil.matches(address, [], trustedProxies)) break;
      const candidate = parts[parts.length - i].trim();
      if (!isIP(candidate)) break;
      address = IpUtil.normalize(candidate);
    }
    return address;
  }

  /** Use the network address for IPv6 counters, retaining full addresses for IP rules. */
  static tracker(ip: string): string {
    if (isIP(ip) !== 6) return ip;
    const address = ipaddr.process(ip);
    if (address.kind() === 'ipv4') return address.toString();
    return ipaddr.fromByteArray(address.toByteArray().fill(0, 8)).toString();
  }

  static isPrivate(ip: string): boolean {
    try {
      return PRIVATE_RANGES.has(ipaddr.parse(ip).range());
    } catch {
      return false;
    }
  }

  private static validHeader(req: AnyRequest, name?: string): string | null {
    if (!name) return null;
    const raw = req.headers[name.toLowerCase()];
    if (typeof raw !== 'string' || !isIP(raw.trim())) return null;
    return IpUtil.normalize(raw);
  }

  static normalize(addr: string): string {
    const trimmed = addr.trim();
    try {
      return ipaddr.process(trimmed).toString();
    } catch {
      return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
    }
  }

  static matches(ip: string, ips: string[] = [], cidrs: string[] = []): boolean {
    if (!ip) return false;
    if (ips.includes(ip)) return true;
    if (cidrs.length === 0) return false;

    let parsed: ipaddr.IPv4 | ipaddr.IPv6;
    try {
      parsed = ipaddr.parse(ip);
    } catch {
      return false;
    }

    return IpUtil.compile(cidrs).some(([range, prefix]) =>
      parsed.kind() === range.kind() && parsed.match(range, prefix),
    );
  }
}
