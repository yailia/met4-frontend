import { describe, it, expect } from 'vitest';
import { checkDnsbl, classifyAuth } from './filter.js';

function resolver(map: Record<string, string[] | Error>) {
  return async (host: string) => {
    const v = map[host];
    if (!v) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    if (v instanceof Error) throw v;
    return v;
  };
}

describe('checkDnsbl', () => {
  const zones = ['zen.example', 'bl.example'];

  it('returns the listing zone', async () => {
    const r = resolver({ '4.3.2.1.bl.example': ['127.0.0.2'] });
    expect(await checkDnsbl('1.2.3.4', zones, r)).toBe('bl.example');
  });

  it('handles IPv4-mapped IPv6', async () => {
    const r = resolver({ '4.3.2.1.zen.example': ['127.0.0.4'] });
    expect(await checkDnsbl('::ffff:1.2.3.4', zones, r)).toBe('zen.example');
  });

  it('returns null when not listed', async () => {
    expect(await checkDnsbl('1.2.3.4', zones, resolver({}))).toBeNull();
  });

  it('ignores Spamhaus error codes 127.255.255.x', async () => {
    const r = resolver({ '4.3.2.1.zen.example': ['127.255.255.254'] });
    expect(await checkDnsbl('1.2.3.4', zones, r)).toBeNull();
  });

  it('fails open on DNS errors and timeouts', async () => {
    const slow = () => new Promise<string[]>((res) => setTimeout(() => res(['127.0.0.2']), 200));
    expect(await checkDnsbl('1.2.3.4', zones, slow, 20)).toBeNull();
    expect(await checkDnsbl('1.2.3.4', zones, resolver({ '4.3.2.1.zen.example': new Error('SERVFAIL') }))).toBeNull();
  });

  it('skips private, loopback and IPv6 addresses', async () => {
    const all = async () => ['127.0.0.2'];
    expect(await checkDnsbl('127.0.0.1', zones, all)).toBeNull();
    expect(await checkDnsbl('172.18.0.1', zones, all)).toBeNull();
    expect(await checkDnsbl('2a00::1', zones, all)).toBeNull();
  });
});

describe('classifyAuth', () => {
  it.each([
    [{ spf: 'pass', dkim: 'pass', dmarc: 'pass' }, false],
    [{ spf: 'pass', dkim: 'none', dmarc: 'none' }, false],
    [{ spf: 'none', dkim: 'pass', dmarc: 'none' }, false],
    [{ spf: 'fail', dkim: 'pass', dmarc: 'pass' }, false],
    [{ spf: 'temperror', dkim: 'none', dmarc: 'none' }, false],
    [{ spf: 'pass', dkim: 'pass', dmarc: 'fail' }, true],
    [{ spf: 'fail', dkim: 'none', dmarc: 'none' }, true],
    [{ spf: 'softfail', dkim: 'none', dmarc: 'none' }, true],
    [{ spf: 'none', dkim: 'none', dmarc: 'none' }, true],
    [{ spf: 'permerror', dkim: 'none', dmarc: 'none' }, true],
  ])('%o → spam=%s', (input, spam) => {
    const v = classifyAuth(input);
    expect(v.spam).toBe(spam);
    if (spam) expect(v.reason).not.toBe('');
  });
});
