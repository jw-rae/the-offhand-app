import type { BasePayload } from 'payload'
import type { Conversation, ConversationStore, StoredConversation } from './conversation'

export function createConversationStore(payload: BasePayload): ConversationStore {
  return {
    async load(userId: number): Promise<StoredConversation | null> {
      // Inactive sessions are removed lazily when another update is received.
      await payload.db.pool.query(
        `DELETE FROM telegram_conversations WHERE updated_at < now() - interval '30 days'`,
      )
      const result = await payload.db.pool.query(
        'SELECT revision, state FROM telegram_conversations WHERE user_id = $1',
        [userId],
      )
      const row = result.rows[0] as { revision: number; state: Conversation } | undefined
      return row ? { revision: row.revision, state: row.state } : null
    },
    async save(userId, expectedRevision, state) {
      const result = expectedRevision === null
        ? await payload.db.pool.query(
          `INSERT INTO telegram_conversations (user_id, revision, state)
           VALUES ($1, 1, $2::jsonb) ON CONFLICT (user_id) DO NOTHING RETURNING revision`,
          [userId, JSON.stringify(state)],
        )
        : await payload.db.pool.query(
          `UPDATE telegram_conversations SET revision = revision + 1, state = $3::jsonb, updated_at = now()
           WHERE user_id = $1 AND revision = $2 RETURNING revision`,
          [userId, expectedRevision, JSON.stringify(state)],
        )
      return result.rows[0] ? Number(result.rows[0].revision) : null
    },
  }
}