import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "telegram_conversations" (
      "user_id" bigint PRIMARY KEY,
      "revision" integer NOT NULL DEFAULT 0,
      "state" jsonb NOT NULL,
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`DROP TABLE IF EXISTS "telegram_conversations";`)
}