import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import { initDbOn } from './db.js';
import { createStore, type Store } from './store.js';
import { deliverInbound, deliverLead, handleInbound, handleReply, releaseQuarantined, type TelegramSender } from './core.js';
import type { Mailer } from './mailer.js';
import type { InboundMail } from './types.js';

let db: Client;
let store: Store;

beforeEach(async () => {
  db = createClient({ url: ':memory:' });
  await initDbOn(db);
  store = createStore(db);
});

function fakeTelegram(startId = 1000): TelegramSender & { sent: Array<{ chatId: number; text: string }> } {
  let id = startId;
  const sent: Array<{ chatId: number; text: string }> = [];
  return {
    sent,
    async sendMessage(chatId, text) {
      sent.push({ chatId, text });
      return { message_id: ++id };
    },
  };
}

const okMailer: Mailer = { sendReply: vi.fn().mockResolvedValue({ ok: true }) };

const mail: InboundMail = {
  from: 'Client <client@example.com>',
  fromAddress: 'client@example.com',
  to: 'hello@met4.ru',
  subject: 'Вопрос',
  text: 'Тело',
  attachmentCount: 0,
  messageId: '<abc@x>',
};

describe('deliverInbound', () => {
  it('sends to every owner chat and stores each thread', async () => {
    const telegram = fakeTelegram();
    await deliverInbound({ telegram, store, ownerChatIds: [1, 2], textLimit: 3000 }, mail);

    expect(telegram.sent.map((s) => s.chatId)).toEqual([1, 2]);
    const t = await store.getThread(1, 1001);
    expect(t?.fromEmail).toBe('client@example.com');
    expect(t?.subject).toBe('Вопрос');
  });
});

describe('deliverLead', () => {
  it('sends a formatted lead to owners', async () => {
    const telegram = fakeTelegram();
    await deliverLead({ telegram, ownerChatIds: [7] }, { type: 'contact', fields: { name: 'Иван' } });
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0].text).toContain('Новая заявка');
    expect(telegram.sent[0].text).toContain('Иван');
  });
});

describe('handleReply', () => {
  const deps = () => ({
    store,
    mailer: okMailer,
    owners: [42],
    fromEmail: 'hello@met4.ru',
    fromName: 'МЭТЧ',
  });

  beforeEach(() => vi.clearAllMocks());

  it('rejects a non-owner', async () => {
    const out = await handleReply(deps(), { senderId: 999, chatId: 1, text: 'hi', replyToMessageId: 5 });
    expect(out).toBe('вы не владелец');
    expect(okMailer.sendReply).not.toHaveBeenCalled();
  });

  it('asks for a reply target when none', async () => {
    const out = await handleReply(deps(), { senderId: 42, chatId: 1, text: 'hi', replyToMessageId: undefined });
    expect(out).toContain('reply');
  });

  it('reports when the thread is unknown', async () => {
    const out = await handleReply(deps(), { senderId: 42, chatId: 1, text: 'hi', replyToMessageId: 5 });
    expect(out).toContain('Не нашёл');
  });

  it('sends the reply email and confirms', async () => {
    await store.saveThread(1, 5, {
      fromEmail: 'client@example.com',
      toEmail: 'hello@met4.ru',
      subject: 'Вопрос',
      messageId: null,
    });
    const out = await handleReply(deps(), { senderId: 42, chatId: 1, text: 'Ответ', replyToMessageId: 5 });

    expect(okMailer.sendReply).toHaveBeenCalledWith({
      from: 'hello@met4.ru',
      fromName: 'МЭТЧ',
      to: 'client@example.com',
      subject: 'Re: Вопрос',
      text: 'Ответ',
    });
    expect(out).toContain('✅');
  });

  it('surfaces a send failure', async () => {
    await store.saveThread(1, 5, {
      fromEmail: 'client@example.com',
      toEmail: 'hello@met4.ru',
      subject: 'x',
      messageId: null,
    });
    const failMailer: Mailer = { sendReply: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }) };
    const out = await handleReply(
      { store, mailer: failMailer, owners: [42], fromEmail: 'hello@met4.ru', fromName: 'МЭТЧ' },
      { senderId: 42, chatId: 1, text: 'y', replyToMessageId: 5 }
    );
    expect(out).toContain('boom');
  });
});

describe('handleInbound / quarantine', () => {
  it('delivers clean mail to Telegram', async () => {
    const telegram = fakeTelegram();
    await handleInbound({ telegram, store, ownerChatIds: [1], textLimit: 3000 }, mail, { spam: false, reason: '' });
    expect(telegram.sent).toHaveLength(1);
    expect(await store.listQuarantine(10)).toHaveLength(0);
  });

  it('quarantines spam silently', async () => {
    const telegram = fakeTelegram();
    await handleInbound({ telegram, store, ownerChatIds: [1], textLimit: 3000 }, mail, { spam: true, reason: 'SPF fail' });
    expect(telegram.sent).toHaveLength(0);
    const q = await store.listQuarantine(10);
    expect(q).toHaveLength(1);
    expect(q[0].reason).toBe('SPF fail');
    expect(q[0].mail).toEqual(mail);
    expect(await store.countQuarantinedSince(0)).toBe(1);
  });

  it('releases a quarantined mail to owners and hides it from the list', async () => {
    const telegram = fakeTelegram();
    const deps = { telegram, store, ownerChatIds: [42], textLimit: 3000 };
    const id = await store.quarantine(mail, 'x');

    expect(await releaseQuarantined(deps, 999, id)).toBe('вы не владелец');
    expect(telegram.sent).toHaveLength(0);

    expect(await releaseQuarantined(deps, 42, id)).toContain('доставлено');
    expect(telegram.sent).toHaveLength(1);
    expect(telegram.sent[0].text).toContain('Вопрос');
    expect(await store.listQuarantine(10)).toHaveLength(0);
    // released mail becomes a normal thread so reply works
    expect((await store.getThread(42, 1001))?.fromEmail).toBe('client@example.com');

    expect(await releaseQuarantined(deps, 42, 9999)).toContain('не найдено');
  });

  it('prunes old items', async () => {
    await store.quarantine(mail, 'x');
    await store.pruneQuarantine(Date.now() + 1000);
    expect(await store.countQuarantinedSince(0)).toBe(0);
  });
});
