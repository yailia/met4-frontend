import { Telegraf, Markup } from 'telegraf';
import type { Agent } from 'node:http';
import { handleReply, releaseQuarantined, type DeliverDeps, type ReplyDeps } from './core.js';
import { formatQuarantineList } from './format.js';
import { isOwner } from './owner.js';

export function createBot(
  botToken: string,
  deps: ReplyDeps,
  opts: { agent?: Agent; deliver?: DeliverDeps } = {}
): Telegraf {
  const bot = new Telegraf(botToken, opts.agent ? { telegram: { agent: opts.agent } } : undefined);

  bot.start((ctx) => ctx.reply('MET4 mailbot. Отвечайте на письма через reply на сообщение. /spam — карантин.'));
  bot.command('id', (ctx) => ctx.reply(`chat id: ${ctx.chat.id}`));

  bot.command('spam', async (ctx) => {
    if (!isOwner(ctx.from?.id, deps.owners)) return ctx.reply('вы не владелец');
    const items = await deps.store.listQuarantine(15);
    const buttons = items.map((q) => Markup.button.callback(`📤 #${q.id}`, `rel:${q.id}`));
    const rows: ReturnType<typeof Markup.button.callback>[][] = [];
    for (let i = 0; i < buttons.length; i += 5) rows.push(buttons.slice(i, i + 5));
    await ctx.reply(formatQuarantineList(items), {
      parse_mode: 'HTML',
      ...(rows.length ? Markup.inlineKeyboard(rows) : {}),
    });
  });

  bot.action(/^rel:(\d+)$/, async (ctx) => {
    if (!opts.deliver) return ctx.answerCbQuery('недоступно');
    const id = Number(ctx.match[1]);
    const res = await releaseQuarantined(opts.deliver, ctx.from?.id, id);
    await ctx.answerCbQuery(res);
  });

  bot.on('message', async (ctx) => {
    const msg = ctx.message as { text?: string; reply_to_message?: { message_id: number } };
    const text = typeof msg.text === 'string' ? msg.text : '';
    if (!text || text.startsWith('/')) return;

    const reply = await handleReply(deps, {
      senderId: ctx.from?.id,
      chatId: ctx.chat?.id ?? 0,
      text,
      replyToMessageId: msg.reply_to_message?.message_id,
    });
    await ctx.reply(reply);
  });

  bot.catch((err) => console.error('[bot] error:', err));
  return bot;
}
