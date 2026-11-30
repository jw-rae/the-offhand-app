import payloadConfig from '@payload-config'
import { getPayload } from 'payload'
import {
  answerTelegramCallback,
  createTelegramDraft,
  findTelegramDraft,
  getAssistantConfig,
  notifyTelegram,
  notifyTelegramStart,
  sendTelegramMessage,
  transcribeVoice,
} from '@/lib/telegram/assistant'
import { processConversation } from '@/lib/telegram/conversation'
import { createConversationStore } from '@/lib/telegram/conversation-store'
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
    const payload = await getLocalPayload()
    await processConversation(message, {
      store: createConversationStore(payload),
      transcribe: (fileId) => transcribeVoice(fileId, assistantConfig),
      findDraft: (updateId) => findTelegramDraft(payload, updateId),
      createDraft: (updateId, brief, options) => createTelegramDraft(
        payload,
        { kind: 'text', updateId, userId: message.userId, text: brief },
        telegramConfig.authorMap[String(message.userId)],
        null,
        assistantConfig,
        options,
      ),
      sendMessage: (text, keyboard) => sendTelegramMessage(message.userId, text, telegramConfig.botToken, keyboard),
      notifyDraft: (draft, keyboard) => notifyTelegram(
        message.userId,
        draft.title,
        Number(draft.id),
        telegramConfig.botToken,
        keyboard,
      ),
      answerCallback: (callbackId) => answerTelegramCallback(callbackId, telegramConfig.botToken),
      // Avoid logging briefs, transcripts, or upstream request bodies.
      logFailure: (stage) => console.warn(`Telegram conversation failed during ${stage}.`),
    })
    return json({ ok: 'true' }, 200)
  } catch (error) {
    if (error instanceof WebhookRequestError) {
      return json({ error: error.message }, error.status)
    }

    console.error('Telegram webhook request could not be processed.', error)
    return json({ error: 'Webhook request could not be processed.' }, 500)
  }
}
