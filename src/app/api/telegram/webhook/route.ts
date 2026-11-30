import payloadConfig from '@payload-config'
import { getPayload } from 'payload'
import {
  createTelegramDraft,
  findTelegramDraft,
  getAssistantConfig,
  notifyTelegram,
  notifyTelegramStart,
  sendTelegramMessage,
  transcribeVoice,
} from '@/lib/telegram/assistant'
import { processTelegramMessage } from '@/lib/telegram/process-message'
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

    // Azure's short-audio transcription API only supports 60 seconds.
    if (message.kind === 'voice' && message.duration > 60) {
      await sendTelegramMessage(
        message.userId,
        'Sorry, voice notes over 60 seconds are not supported yet. Please send a shorter recording.',
        telegramConfig.botToken,
      )
      return json({ ok: 'true' }, 200)
    }

    let payloadPromise: ReturnType<typeof getPayload> | undefined
    const getLocalPayload = () => {
      payloadPromise ??= getPayload({ config: payloadConfig })
      return payloadPromise
    }
    const result = await processTelegramMessage(message, {
      hasExistingDraft: async () =>
        Boolean(await findTelegramDraft(await getLocalPayload(), message.updateId)),
      transcribe: (fileId) => transcribeVoice(fileId, assistantConfig),
      createDraft: async (transcript) => createTelegramDraft(
        await getLocalPayload(),
        message,
        telegramConfig.authorMap[String(message.userId)],
        transcript,
        assistantConfig,
      ),
      sendMessage: (text) => sendTelegramMessage(message.userId, text, telegramConfig.botToken),
      notifyDraft: (draft) => notifyTelegram(
        message.userId,
        draft.title,
        Number(draft.id),
        telegramConfig.botToken,
      ),
      logFailure: (stage, error) => {
        console.error(`Telegram draft processing failed during ${stage}.`, error)
      },
      logNotificationFailure: () => {
        console.warn('Telegram feedback could not be delivered.')
      },
    })
    return result === 'processed'
      ? json({ ok: 'true' }, 200)
      : json({ error: 'Telegram update could not be processed.' }, 500)
  } catch (error) {
    if (error instanceof WebhookRequestError) {
      return json({ error: error.message }, error.status)
    }

    console.error('Telegram webhook request could not be processed.', error)
    return json({ error: 'Webhook request could not be processed.' }, 500)
  }
}
