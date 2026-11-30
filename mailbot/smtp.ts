import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import type { InboundMail } from './types.js';
import { CLEAN, type Verdict } from './filter.js';

export interface SmtpServerHandle {
  listen(port: number, host?: string, cb?: () => void): void;
  close(cb?: () => void): void;
}

// Loose shapes for the parts of mailparser / smtp-server we touch.
interface ParsedLike {
  from?: { text?: string; value?: Array<{ address?: string; name?: string }> };
  to?: { text?: string };
  subject?: string;
  text?: string;
  html?: string | false;
  messageId?: string;
  attachments?: unknown[];
}
interface EnvelopeLike {
  mailFrom?: { address?: string } | false;
  rcptTo?: Array<{ address: string }>;
}

// Pull the bare address out of a "Name <addr@host>" header, or return the
// trimmed input if it is already bare.
export function extractAddress(text?: string): string {
  if (!text) return '';
  const m = text.match(/<([^>]+)>/);
  return (m ? m[1] : text).trim();
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildInbound(parsed: ParsedLike, envelope: EnvelopeLike): InboundMail {
  const rcpts = (envelope.rcptTo ?? []).map((r) => r.address);
  const to = rcpts.join(', ') || parsed.to?.text || '';
  const envelopeFrom = envelope.mailFrom ? envelope.mailFrom.address : undefined;
  const from = parsed.from?.text || envelopeFrom || 'unknown';
  const fromAddress =
    parsed.from?.value?.[0]?.address || extractAddress(parsed.from?.text) || envelopeFrom || '';
  const text = (parsed.text ?? '').trim() || (parsed.html ? stripHtml(parsed.html) : '');
  return {
    from,
    fromAddress,
    to,
    subject: parsed.subject ?? '',
    text,
    attachmentCount: parsed.attachments?.length ?? 0,
    messageId: parsed.messageId ?? null,
  };
}

export interface SessionInfo {
  remoteAddress: string;
  helo: string;
  sender: string;
}

export interface SmtpDeps {
  allowedRecipients: string[];
  onMail: (mail: InboundMail, verdict: Verdict) => Promise<void>;
  // Return a rejection reason to drop the connection before any data, or null.
  checkConnect?: (remoteAddress: string) => Promise<string | null>;
  // Classify the full raw message (SPF/DKIM/DMARC etc).
  verify?: (raw: Buffer, session: SessionInfo) => Promise<Verdict>;
  maxBytes?: number;
}

function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function smtpError(code: number, message: string): Error {
  const err = new Error(message) as Error & { responseCode: number };
  err.responseCode = code;
  return err;
}

export function createSmtpServer(deps: SmtpDeps): SmtpServerHandle {
  const allowed = new Set(deps.allowedRecipients.map((a) => a.trim().toLowerCase()));
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    size: deps.maxBytes ?? 15 * 1024 * 1024,
    onConnect(session: { remoteAddress: string }, cb: (err?: Error) => void) {
      if (!deps.checkConnect) return cb();
      deps.checkConnect(session.remoteAddress).then(
        (reason) => {
          if (!reason) return cb();
          console.log(`[smtp] reject ${session.remoteAddress}: ${reason}`);
          cb(smtpError(554, `Rejected: ${reason}`));
        },
        () => cb()
      );
    },
    onRcptTo(address: { address: string }, _session: unknown, cb: (err?: Error) => void) {
      if (allowed.has(address.address.trim().toLowerCase())) return cb();
      return cb(smtpError(550, 'No such user'));
    },
    onData(
      stream: NodeJS.ReadableStream,
      session: { envelope: EnvelopeLike; remoteAddress: string; hostNameAppearsAs?: string },
      cb: (err?: Error) => void
    ) {
      readAll(stream)
        .then(async (raw) => {
          const parsed: ParsedLike = await simpleParser(raw);
          const mail = buildInbound(parsed, session.envelope);
          const verdict = deps.verify
            ? await deps.verify(raw, {
                remoteAddress: session.remoteAddress,
                helo: session.hostNameAppearsAs ?? '',
                sender: session.envelope.mailFrom ? session.envelope.mailFrom.address ?? '' : '',
              })
            : CLEAN;
          console.log(
            `[smtp] ${session.remoteAddress} ${mail.fromAddress} → ${mail.to}: ${verdict.spam ? `SPAM (${verdict.reason})` : 'ok'}`
          );
          await deps.onMail(mail, verdict);
          cb();
        })
        .catch((err: Error) => {
          console.error('[smtp] parse/deliver error:', err.message);
          cb(err);
        });
    },
  });
  server.on('error', (err: Error) => console.error('[smtp] server error:', err.message));
  return server as SmtpServerHandle;
}
