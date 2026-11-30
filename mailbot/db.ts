import { createClient, type Client } from '@libsql/client';

export async function initDbOn(db: Client): Promise<Client> {
  await db.execute(`CREATE TABLE IF NOT EXISTS threads (
    chat_id INTEGER NOT NULL,
    tg_message_id INTEGER NOT NULL,
    from_email TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    message_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (chat_id, tg_message_id)
  )`);
  await db.execute(`CREATE TABLE IF NOT EXISTS quarantine (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_text TEXT NOT NULL,
    from_address TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    attachment_count INTEGER NOT NULL,
    message_id TEXT,
    reason TEXT NOT NULL,
    released INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )`);
  return db;
}

export async function initDb(url: string): Promise<Client> {
  return initDbOn(createClient({ url }));
}
