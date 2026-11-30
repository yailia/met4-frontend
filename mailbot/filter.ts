import { promises as dns } from 'node:dns';
import { authenticate } from 'mailauth';

export interface Verdict {
  spam: boolean;
  reason: string;
}

export const CLEAN: Verdict = { spam: false, reason: '' };

export type Resolve4 = (host: string) => Promise<string[]>;

export const DEFAULT_DNSBL_ZONES = ['zen.spamhaus.org', 'psbl.surriel.com'];

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms).unref?.()),
  ]);
}

// Real listings are 127.0.0.2–127.0.0.255; 127.255.255.x are Spamhaus
// error codes (e.g. "query via public resolver") and must not block mail.
function isListing(addr: string): boolean {
  return addr.startsWith('127.0.0.') && addr !== '127.0.0.1';
}

// Returns the first zone that lists the IPv4 address, or null. Fails open on
// DNS errors/timeouts so a flaky resolver never blocks legit mail.
export async function checkDnsbl(
  ip: string,
  zones: string[] = DEFAULT_DNSBL_ZONES,
  resolve4: Resolve4 = (h) => dns.resolve4(h),
  timeoutMs = 3000
): Promise<string | null> {
  const v4 = ip.replace(/^::ffff:/, '');
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return null;
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v4)) return null;
  const rev = v4.split('.').reverse().join('.');
  const hits = await Promise.all(
    zones.map((z) =>
      withTimeout(resolve4(`${rev}.${z}`), timeoutMs).then(
        (addrs) => (addrs.some(isListing) ? z : null),
        () => null
      )
    )
  );
  return hits.find((h) => h !== null) ?? null;
}

export interface AuthSummary {
  spf: string;
  dkim: string;
  dmarc: string;
}

// Decide from SPF/DKIM/DMARC results. Hard failures → spam. No authentication
// at all (no SPF record and no valid DKIM) is also treated as spam: every real
// mail provider publishes SPF and signs with DKIM nowadays.
export function classifyAuth(a: AuthSummary): Verdict {
  if (a.dmarc === 'fail') return { spam: true, reason: 'DMARC fail' };
  if (a.dkim === 'pass') return CLEAN;
  if (a.spf === 'fail' || a.spf === 'softfail') return { spam: true, reason: `SPF ${a.spf}` };
  if (a.spf === 'pass') return CLEAN;
  if (a.spf === 'none' || a.spf === 'permerror' || a.spf === 'neutral') {
    return { spam: true, reason: `нет SPF/DKIM (SPF ${a.spf})` };
  }
  return CLEAN;
}

export interface AuthInput {
  ip: string;
  helo: string;
  sender: string;
  mta: string;
}

export async function checkAuth(raw: Buffer, input: AuthInput): Promise<Verdict> {
  try {
    const res = await withTimeout(
      authenticate(raw, {
        ip: input.ip.replace(/^::ffff:/, ''),
        helo: input.helo,
        sender: input.sender,
        mta: input.mta,
        disableArc: true,
        disableBimi: true,
      }),
      15000
    );
    const dkimPass = res.dkim.results.some((r) => r.status.result === 'pass');
    return classifyAuth({
      spf: res.spf ? res.spf.status.result : 'none',
      dkim: dkimPass ? 'pass' : 'none',
      dmarc: res.dmarc ? res.dmarc.status.result : 'none',
    });
  } catch (err) {
    console.error('[filter] auth check failed:', (err as Error).message);
    return CLEAN;
  }
}
