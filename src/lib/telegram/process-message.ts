import type { TelegramMessage } from './webhook'

type Draft = { id: string | number; title: string }
type Stage = 'starting' | 'transcribing' | 'drafting'

type DraftProcessingDependencies = {
  hasExistingDraft: () => Promise<boolean>
  transcribe: (fileId: string) => Promise<string>
  createDraft: (transcript: string | null) => Promise<Draft>
  sendMessage: (text: string) => Promise<void>
  notifyDraft: (draft: Draft) => Promise<void>
  logFailure: (stage: Stage, error: unknown) => void
  logNotificationFailure: () => void
}

export async function processTelegramMessage(
  message: TelegramMessage,
  dependencies: DraftProcessingDependencies,
): Promise<'processed' | 'failed'> {
  let stage: Stage = 'starting'

  async function sendFeedback(text: string): Promise<void> {
    try {
      await dependencies.sendMessage(text)
    } catch {
      dependencies.logNotificationFailure()
    }
  }

  try {
    if (await dependencies.hasExistingDraft()) return 'processed'

    let transcript: string | null = null
    if (message.kind === 'voice') {
      stage = 'transcribing'
      await sendFeedback('Voice note received. I’m transcribing it now.')
      transcript = await dependencies.transcribe(message.fileId)
      stage = 'drafting'
      await sendFeedback('Transcription complete. I’m writing your draft now.')
    } else {
      stage = 'drafting'
      await sendFeedback('Message received. I’m writing your draft now.')
    }

    const draft = await dependencies.createDraft(transcript)
    try {
      await dependencies.notifyDraft(draft)
    } catch {
      dependencies.logNotificationFailure()
    }
    return 'processed'
  } catch (error) {
    dependencies.logFailure(stage, error)
    const action = stage === 'transcribing'
      ? 'transcribe your voice note'
      : stage === 'drafting'
        ? 'create your draft'
        : 'start processing your message'
    await sendFeedback(`Sorry, I couldn’t ${action}. Telegram may retry automatically.`)
    return 'failed'
  }
}