import { SMTPServer } from 'smtp-server';
import { simpleParser } from 'mailparser';
import type { InboundMail } from './types.js';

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

export interface SmtpDeps {
  allowedRecipients: string[];
  onMail: (mail: InboundMail) => Promise<void>;
  maxBytes?: number;
}

export function createSmtpServer(deps: SmtpDeps): SmtpServerHandle {
  const allowed = new Set(deps.allowedRecipients.map((a) => a.trim().toLowerCase()));
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    size: deps.maxBytes ?? 15 * 1024 * 1024,
    onRcptTo(address: { address: string }, _session: unknown, cb: (err?: Error) => void) {
      if (allowed.has(address.address.trim().toLowerCase())) return cb();
      const err = new Error('No such user') as Error & { responseCode: number };
      err.responseCode = 550;
      return cb(err);
    },
    onData(
      stream: NodeJS.ReadableStream,
      session: { envelope: EnvelopeLike },
      cb: (err?: Error) => void
    ) {
      simpleParser(stream)
        .then(async (parsed: ParsedLike) => {
          await deps.onMail(buildInbound(parsed, session.envelope));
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
