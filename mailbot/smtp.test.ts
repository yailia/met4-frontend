import { describe, it, expect } from 'vitest';
import net from 'node:net';
import { buildInbound, createSmtpServer, extractAddress, type SmtpServerHandle } from './smtp.js';
import type { InboundMail } from './types.js';

describe('extractAddress', () => {
  it('pulls the address out of a display-name header', () => {
    expect(extractAddress('Test Sender <bob@example.com>')).toBe('bob@example.com');
  });
  it('returns a bare address unchanged', () => {
    expect(extractAddress('bob@example.com')).toBe('bob@example.com');
  });
  it('returns empty for undefined', () => {
    expect(extractAddress(undefined)).toBe('');
  });
});

describe('buildInbound', () => {
  it('prefers envelope recipients for To', () => {
    const mail = buildInbound(
      {
        from: { text: 'A <a@x.com>', value: [{ address: 'a@x.com', name: 'A' }] },
        subject: 'Hi',
        text: 'body',
        messageId: '<m@x>',
      },
      { mailFrom: { address: 'a@x.com' }, rcptTo: [{ address: 'hello@met4.ru' }] }
    );
    expect(mail.to).toBe('hello@met4.ru');
    expect(mail.from).toBe('A <a@x.com>');
    expect(mail.fromAddress).toBe('a@x.com');
    expect(mail.subject).toBe('Hi');
    expect(mail.text).toBe('body');
    expect(mail.messageId).toBe('<m@x>');
  });

  it('falls back to stripped html when no text', () => {
    const mail = buildInbound(
      { html: '<p>Hello <b>world</b></p>' },
      { rcptTo: [{ address: 'x@met4.ru' }] }
    );
    expect(mail.text).toBe('Hello world');
  });

  it('counts attachments', () => {
    const mail = buildInbound({ attachments: [{}, {}] }, { rcptTo: [{ address: 'x@met4.ru' }] });
    expect(mail.attachmentCount).toBe(2);
  });
});

interface SmtpClient {
  read(): Promise<string>;
  write(s: string): void;
  end(): void;
}

function smtpClient(port: number): SmtpClient {
  const sock = net.createConnection(port, '127.0.0.1');
  const queue: string[] = [];
  let resolver: ((s: string) => void) | null = null;
  sock.on('data', (b) => {
    const s = b.toString();
    if (resolver) {
      const r = resolver;
      resolver = null;
      r(s);
    } else queue.push(s);
  });
  return {
    read: () =>
      new Promise<string>((res) => {
        const q = queue.shift();
        if (q) res(q);
        else resolver = res;
      }),
    write: (s) => sock.write(s + '\r\n'),
    end: () => sock.end(),
  };
}

describe('createSmtpServer (integration)', () => {
  it('accepts a @met4.ru message and delivers it', async () => {
    let delivered: InboundMail | null = null;
    let resolveMail!: () => void;
    const gotMail = new Promise<void>((r) => (resolveMail = r));

    const server = createSmtpServer({
      allowedRecipients: ['hello@met4.ru'],
      onMail: async (m) => {
        delivered = m;
        resolveMail();
      },
    });
    const port = await new Promise<number>((res) => {
      server.listen(0, '127.0.0.1', () => {
        res((server as unknown as { server: net.Server }).server.address() ? ((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port : 0);
      });
    });

    try {
      const c = smtpClient(port);
      expect(await c.read()).toMatch(/^220/);
      c.write('HELO test');
      expect(await c.read()).toMatch(/^250/);
      c.write('MAIL FROM:<sender@outside.com>');
      expect(await c.read()).toMatch(/^250/);
      c.write('RCPT TO:<hello@met4.ru>');
      expect(await c.read()).toMatch(/^250/);
      c.write('DATA');
      expect(await c.read()).toMatch(/^354/);
      c.write('Subject: Test subject\r\nMessage-ID: <m1@outside.com>\r\n\r\nHello there\r\n.');
      expect(await c.read()).toMatch(/^250/);
      c.write('QUIT');
      c.end();

      await gotMail;
      expect(delivered).not.toBeNull();
      expect(delivered!.to).toBe('hello@met4.ru');
      expect(delivered!.subject).toBe('Test subject');
      expect(delivered!.text).toContain('Hello there');
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it.each([
    ['stranger@other.com', /^550/],
    ['random@met4.ru', /^550/],
    ['info@met4.ru', /^550/],
    ['HELLO@MET4.RU', /^250/],
  ])('RCPT TO %s', async (rcpt, expected) => {
    const server = createSmtpServer({ allowedRecipients: ['hello@met4.ru'], onMail: async () => {} });
    const port = await new Promise<number>((res) => {
      server.listen(0, '127.0.0.1', () =>
        res(((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port)
      );
    });
    try {
      const c = smtpClient(port);
      expect(await c.read()).toMatch(/^220/);
      c.write('HELO test');
      expect(await c.read()).toMatch(/^250/);
      c.write('MAIL FROM:<sender@outside.com>');
      expect(await c.read()).toMatch(/^250/);
      c.write(`RCPT TO:<${rcpt}>`);
      expect(await c.read()).toMatch(expected);
      c.end();
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});

describe('createSmtpServer filters', () => {
  async function start(deps: Parameters<typeof createSmtpServer>[0]) {
    const server = createSmtpServer(deps);
    const port = await new Promise<number>((res) => {
      server.listen(0, '127.0.0.1', () =>
        res(((server as unknown as { server: net.Server }).server.address() as net.AddressInfo).port)
      );
    });
    return { server, port };
  }

  it('rejects the connection when checkConnect returns a reason', async () => {
    const { server, port } = await start({
      allowedRecipients: ['hello@met4.ru'],
      onMail: async () => {},
      checkConnect: async () => 'listed in zen',
    });
    try {
      const c = smtpClient(port);
      expect(await c.read()).toMatch(/^554/);
      c.end();
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it('passes raw message, session and verdict through', async () => {
    let got: { verdict?: unknown; raw?: string; helo?: string; sender?: string } = {};
    let done!: () => void;
    const delivered = new Promise<void>((r) => (done = r));
    const { server, port } = await start({
      allowedRecipients: ['hello@met4.ru'],
      verify: async (raw, s) => {
        got.raw = raw.toString();
        got.helo = s.helo;
        got.sender = s.sender;
        return { spam: true, reason: 'SPF fail' };
      },
      onMail: async (_m, verdict) => {
        got.verdict = verdict;
        done();
      },
    });
    try {
      const c = smtpClient(port);
      expect(await c.read()).toMatch(/^220/);
      c.write('EHLO mx.outside.com');
      expect(await c.read()).toMatch(/^250/);
      c.write('MAIL FROM:<sender@outside.com>');
      expect(await c.read()).toMatch(/^250/);
      c.write('RCPT TO:<hello@met4.ru>');
      expect(await c.read()).toMatch(/^250/);
      c.write('DATA');
      expect(await c.read()).toMatch(/^354/);
      c.write('Subject: S\r\n\r\nBody\r\n.');
      expect(await c.read()).toMatch(/^250/);
      c.end();
      await delivered;
      expect(got.verdict).toEqual({ spam: true, reason: 'SPF fail' });
      expect(got.raw).toContain('Subject: S');
      expect(got.helo).toBe('mx.outside.com');
      expect(got.sender).toBe('sender@outside.com');
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });
});
