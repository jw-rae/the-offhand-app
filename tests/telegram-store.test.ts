import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { PgDialect } from '@payloadcms/db-postgres/drizzle/pg-core'
import type { SQL } from '@payloadcms/db-postgres/drizzle'
import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres'
import type { BasePayload } from 'payload'
import { createConversationStore } from '../src/lib/telegram/conversation-store'
import { up, down } from '../src/migrations/20261201_000000_add_telegram_conversations'

test('conversation migration and store use valid PostgreSQL with atomic revisions and retention', async () => {
  const db = new PGlite()
  const dialect = new PgDialect()
  const migration = {
    db: { execute: async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement)
      return db.query(sql, params)
    } },
  }
  try {
    await up(migration as unknown as MigrateUpArgs)
    await up(migration as unknown as MigrateUpArgs)
    const payload = { db: { pool: { query: (sql: string, params?: unknown[]) => db.query(sql, params) } } } as unknown as BasePayload
    const store = createConversationStore(payload)
    const state = { stage: 'tone' as const, token: '0123456789abcdef', seen: [1], brief: 'A private brief' }
    assert.equal(await store.load(5995287688), null)
    assert.equal(await store.save(5995287688, null, state), 1)
    assert.equal(await store.save(5995287688, null, state), null)
    assert.deepEqual(await store.load(5995287688), { revision: 1, state })
    assert.equal(await store.save(789, null, { ...state, brief: 'A different user' }), 1)
    assert.equal((await store.load(789))?.state.brief, 'A different user')
    const attempts = await Promise.all([
      store.save(5995287688, 1, { ...state, stage: 'length' }),
      store.save(5995287688, 1, { ...state, stage: 'confirm' }),
    ])
    assert.deepEqual(attempts.sort((a, b) => (a ?? 0) - (b ?? 0)), [null, 2])
    assert.equal((await store.load(5995287688))?.revision, 2)
    await db.query(`UPDATE telegram_conversations SET updated_at = now() - interval '31 days' WHERE user_id = $1`, [5995287688])
    assert.equal(await store.load(5995287688), null)
    assert.ok(await store.load(789))
    await down(migration as unknown as MigrateDownArgs)
    const tables = await db.query<{ name: string | null }>("SELECT to_regclass('public.telegram_conversations')::text AS name")
    assert.equal(tables.rows[0].name, null)
  } finally {
    await db.close()
  }
})