import { serve } from '@hono/node-server';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { loadConfig } from './config.js';
import { initDb } from './db.js';
import { createStore } from './store.js';
import { createMailer } from './mailer.js';
import { createBot } from './bot.js';
import { createSmtpServer } from './smtp.js';
import { createHttpApp } from './http.js';
import { deliverLead, handleInbound, type DeliverDeps, type TelegramSender } from './core.js';
import { checkAuth, checkDnsbl } from './filter.js';
import { formatDigest } from './format.js';

const config = loadConfig();
const db = await initDb(config.dbUrl);
const store = createStore(db);
const mailer = createMailer(config);

const agent = config.telegramProxy ? new SocksProxyAgent(config.telegramProxy) : undefined;
if (agent) console.log('Telegram traffic routed through proxy');

const telegram: TelegramSender = {
  sendMessage: (chatId, text, extra) =>
    bot.telegram
      .sendMessage(chatId, text, extra as Parameters<typeof bot.telegram.sendMessage>[2])
      .then((m) => ({ message_id: m.message_id })),
};

const deliver: DeliverDeps = {
  telegram,
  store,
  ownerChatIds: config.ownerChatIds,
  textLimit: config.textLimit,
};

const bot = createBot(
  config.botToken,
  {
    store,
    mailer,
    owners: config.ownerChatIds,
    fromEmail: config.fromEmail,
    fromName: config.fromName,
  },
  { agent, deliver }
);

const smtp = createSmtpServer({
  allowedRecipients: config.allowedRecipients,
  checkConnect: config.spamFilter
    ? async (ip) => {
        const zone = await checkDnsbl(ip, config.dnsblZones);
        return zone ? `${ip} listed in ${zone}` : null;
      }
    : undefined,
  verify: config.spamFilter
    ? (raw, s) =>
        checkAuth(raw, { ip: s.remoteAddress, helo: s.helo, sender: s.sender, mta: config.mtaHostname })
    : undefined,
  onMail: (mail, verdict) => handleInbound(deliver, mail, verdict),
});
smtp.listen(config.smtpPort, '0.0.0.0', () => console.log(`SMTP listening on :${config.smtpPort}`));

const http = createHttpApp({
  internalToken: config.internalToken,
  onLead: (lead) => deliverLead({ telegram, ownerChatIds: config.ownerChatIds }, lead),
});
serve({ fetch: http.fetch, port: config.httpPort }, (i) => console.log(`HTTP listening on :${i.port}`));

// Daily quarantine digest at 06:00 UTC (09:00 MSK); also prunes items older than 30 days.
const DAY = 24 * 60 * 60 * 1000;
async function sendDigest(): Promise<void> {
  try {
    const now = Date.now();
    await store.pruneQuarantine(now - 30 * DAY);
    const n = await store.countQuarantinedSince(now - DAY);
    if (n === 0) return;
    for (const chatId of config.ownerChatIds) {
      await telegram.sendMessage(chatId, formatDigest(n), { parse_mode: 'HTML' });
    }
  } catch (err) {
    console.error('[digest] failed:', (err as Error).message);
  }
}
const next = new Date();
next.setUTCHours(6, 0, 0, 0);
if (next.getTime() <= Date.now()) next.setTime(next.getTime() + DAY);
setTimeout(() => {
  void sendDigest();
  setInterval(() => void sendDigest(), DAY);
}, next.getTime() - Date.now());

bot.launch().catch((err) => console.error('[bot] launch failed:', err));
console.log('Mailbot started');

const shutdown = (sig: string) => {
  bot.stop(sig);
  smtp.close();
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
