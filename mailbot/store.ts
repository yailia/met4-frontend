import type { Client } from '@libsql/client';
import type { InboundMail, QuarantineItem, ThreadRecord } from './types.js';

export interface Store {
  saveThread(chatId: number, tgMessageId: number, rec: ThreadRecord): Promise<void>;
  getThread(chatId: number, tgMessageId: number): Promise<ThreadRecord | null>;
  quarantine(mail: InboundMail, reason: string): Promise<number>;
  listQuarantine(limit: number): Promise<QuarantineItem[]>;
  getQuarantined(id: number): Promise<QuarantineItem | null>;
  markReleased(id: number): Promise<void>;
  countQuarantinedSince(since: number): Promise<number>;
  pruneQuarantine(olderThan: number): Promise<void>;
}

function rowToItem(row: Record<string, unknown>): QuarantineItem {
  return {
    id: Number(row.id),
    reason: row.reason as string,
    createdAt: Number(row.created_at),
    mail: {
      from: row.from_text as string,
      fromAddress: row.from_address as string,
      to: row.to_email as string,
      subject: row.subject as string,
      text: row.body as string,
      attachmentCount: Number(row.attachment_count),
      messageId: (row.message_id as string | null) ?? null,
    },
  };
}

export function createStore(db: Client): Store {
  return {
    async saveThread(chatId, tgMessageId, rec) {
      await db.execute({
        sql: `INSERT INTO threads (chat_id, tg_message_id, from_email, to_email, subject, message_id, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(chat_id, tg_message_id) DO UPDATE SET
                from_email = excluded.from_email,
                to_email = excluded.to_email,
                subject = excluded.subject,
                message_id = excluded.message_id`,
        args: [chatId, tgMessageId, rec.fromEmail, rec.toEmail, rec.subject, rec.messageId, Date.now()],
      });
    },

    async getThread(chatId, tgMessageId) {
      const res = await db.execute({
        sql: 'SELECT from_email, to_email, subject, message_id FROM threads WHERE chat_id = ? AND tg_message_id = ?',
        args: [chatId, tgMessageId],
      });
      const row = res.rows[0];
      if (!row) return null;
      return {
        fromEmail: row.from_email as string,
        toEmail: row.to_email as string,
        subject: row.subject as string,
        messageId: (row.message_id as string | null) ?? null,
      };
    },

    async quarantine(mail, reason) {
      const res = await db.execute({
        sql: `INSERT INTO quarantine (from_text, from_address, to_email, subject, body, attachment_count, message_id, reason, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [mail.from, mail.fromAddress, mail.to, mail.subject, mail.text, mail.attachmentCount, mail.messageId, reason, Date.now()],
      });
      return Number(res.lastInsertRowid);
    },

    async listQuarantine(limit) {
      const res = await db.execute({
        sql: 'SELECT * FROM quarantine WHERE released = 0 ORDER BY id DESC LIMIT ?',
        args: [limit],
      });
      return res.rows.map((r) => rowToItem(r as unknown as Record<string, unknown>));
    },

    async getQuarantined(id) {
      const res = await db.execute({ sql: 'SELECT * FROM quarantine WHERE id = ?', args: [id] });
      const row = res.rows[0];
      return row ? rowToItem(row as unknown as Record<string, unknown>) : null;
    },

    async markReleased(id) {
      await db.execute({ sql: 'UPDATE quarantine SET released = 1 WHERE id = ?', args: [id] });
    },

    async countQuarantinedSince(since) {
      const res = await db.execute({
        sql: 'SELECT COUNT(*) AS n FROM quarantine WHERE created_at >= ?',
        args: [since],
      });
      return Number(res.rows[0]?.n ?? 0);
    },

    async pruneQuarantine(olderThan) {
      await db.execute({ sql: 'DELETE FROM quarantine WHERE created_at < ?', args: [olderThan] });
    },
  };
}
