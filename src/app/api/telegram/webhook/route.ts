import payloadConfig from '@payload-config'
import { getPayload } from 'payload'
import {
  createTelegramDraft,
  findTelegramDraft,
  getAssistantConfig,
  notifyTelegram,
  notifyTelegramStart,
  transcribeVoice,
} from '@/lib/telegram/assistant'
import {
  claimUpdate,
  completeUpdate,
  failUpdate,
  getUpdateStatus,
} from '@/lib/telegram/idempotency'
import {
  getTelegramConfig,
  hasValidSecret,
  parseAllowedMessage,
  readTelegramUpdate,
  WebhookRequestError,
} from '@/lib/telegram/webhook'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function json(body: Record<string, string>, status: number): Response {
  return Response.json(body, { status })
}

export async function POST(request: Request): Promise<Response> {
  const telegramConfig = getTelegramConfig()
  const assistantConfig = telegramConfig
    ? getAssistantConfig(telegramConfig.botToken)
    : null
  if (!telegramConfig || !assistantConfig) {
    return json({ error: 'Telegram webhook is not configured.' }, 503)
  }

  if (
    !hasValidSecret(
      request.headers.get('x-telegram-bot-api-secret-token'),
      telegramConfig.secret,
    )
  ) {
    return json({ error: 'Unauthorized.' }, 401)
  }

  try {
    const update = await readTelegramUpdate(request)
    const message = parseAllowedMessage(update, telegramConfig.authorMap)
    if (!message) return json({ ok: 'true' }, 200)

    const payload = await getPayload({ config: payloadConfig })
    const existingDraft = await findTelegramDraft(payload, message.updateId)
    if (existingDraft) return json({ ok: 'true' }, 200)

    if (!(await claimUpdate(payload, message.updateId))) {
      const status = await getUpdateStatus(payload, message.updateId)
      return status === 'completed'
        ? json({ ok: 'true' }, 200)
        : json({ error: 'Telegram update is already being processed.' }, 503)
    }

    try {
      if (
        message.kind === 'text' &&
        /^\/(start|help)(?:@[^\s]+)?(?:\s*)$/i.test(message.text.trim())
      ) {
        try {
          await notifyTelegramStart(message.userId, telegramConfig.botToken)
        } catch {
          console.warn('Telegram start/help response could not be delivered.')
        }
        return json({ ok: 'true' }, 200)
      }

      const transcript =
        message.kind === 'voice'
          ? await transcribeVoice(message.fileId, assistantConfig)
          : null
      const post = await createTelegramDraft(
        payload,
        message,
        telegramConfig.authorMap[String(message.userId)],
        transcript,
        assistantConfig,
      )
      await completeUpdate(payload, message.updateId, Number(post.id))

      try {
        await notifyTelegram(
          message.userId,
          post.title,
          Number(post.id),
          telegramConfig.botToken,
        )
      } catch {
        console.warn('Telegram draft notification could not be delivered.')
      }
      return json({ ok: 'true' }, 200)
    } catch (error) {
      try {
        await failUpdate(payload, message.updateId)
      } catch {
        console.error('Telegram update failure state could not be saved.')
      }
      console.error('Telegram update could not be converted into a draft.', error)
      return json({ error: 'Telegram update could not be processed.' }, 500)
    }
  } catch (error) {
    if (error instanceof WebhookRequestError) {
      return json({ error: error.message }, error.status)
    }

    console.error('Telegram webhook request could not be processed.', error)
    return json({ error: 'Webhook request could not be processed.' }, 500)
  }
}
