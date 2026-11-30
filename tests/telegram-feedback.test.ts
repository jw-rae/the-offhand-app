import assert from 'node:assert/strict'
import test from 'node:test'
import { processTelegramMessage } from '../src/lib/telegram/process-message'
import type { TelegramMessage } from '../src/lib/telegram/webhook'

const voice: TelegramMessage = {
  kind: 'voice', updateId: 123, userId: 456, fileId: 'voice-file', duration: 30,
}
const text: TelegramMessage = {
  kind: 'text', updateId: 124, userId: 456, text: 'Write about the park.',
}

type Dependencies = Parameters<typeof processTelegramMessage>[1]

function makeDependencies(events: string[]): Dependencies {
  return {
    hasExistingDraft: async () => false,
    transcribe: async () => {
      events.push('transcribe')
      return 'Spoken brief'
    },
    createDraft: async (transcript) => {
      events.push(`draft:${transcript}`)
      return { id: 5, title: 'A draft' }
    },
    sendMessage: async (message) => { events.push(message) },
    notifyDraft: async (draft) => { events.push(`complete:${draft.id}`) },
    logFailure: (stage) => { events.push(`failure:${stage}`) },
    logNotificationFailure: () => { events.push('notification failure') },
  }
}

test('voice note receives progress and completion feedback in order', async () => {
  const events: string[] = []
  assert.equal(await processTelegramMessage(voice, makeDependencies(events)), 'processed')
  assert.deepEqual(events, [
    'Voice note received. I’m transcribing it now.',
    'transcribe',
    'Transcription complete. I’m writing your draft now.',
    'draft:Spoken brief',
    'complete:5',
  ])
})

test('text message is acknowledged without transcription', async () => {
  const events: string[] = []
  assert.equal(await processTelegramMessage(text, makeDependencies(events)), 'processed')
  assert.deepEqual(events, [
    'Message received. I’m writing your draft now.',
    'draft:null',
    'complete:5',
  ])
})

test('transcription failures report the stage and remain retryable', async () => {
  const events: string[] = []
  const dependencies = makeDependencies(events)
  dependencies.transcribe = async () => { throw new Error('Speech failed') }
  assert.equal(await processTelegramMessage(voice, dependencies), 'failed')
  assert.deepEqual(events, [
    'Voice note received. I’m transcribing it now.',
    'failure:transcribing',
    'Sorry, I couldn’t transcribe your voice note. Telegram may retry automatically.',
  ])
})

test('draft and database failures send appropriate feedback', async () => {
  for (const stage of ['starting', 'drafting'] as const) {
    const events: string[] = []
    const dependencies = makeDependencies(events)
    if (stage === 'starting') {
      dependencies.hasExistingDraft = async () => { throw new Error('Database failed') }
    } else {
      dependencies.createDraft = async () => { throw new Error('Draft failed') }
    }
    assert.equal(await processTelegramMessage(text, dependencies), 'failed')
    assert.ok(events.includes(`failure:${stage}`))
    assert.match(events.at(-1) ?? '', stage === 'starting' ? /start processing/ : /create your draft/)
  }
})

test('notification errors do not prevent creating a draft', async () => {
  const events: string[] = []
  const dependencies = makeDependencies(events)
  dependencies.sendMessage = async () => { throw new Error('Telegram unavailable') }
  dependencies.notifyDraft = async () => { throw new Error('Telegram unavailable') }
  assert.equal(await processTelegramMessage(voice, dependencies), 'processed')
  assert.ok(events.includes('draft:Spoken brief'))
  assert.equal(events.filter((event) => event === 'notification failure').length, 3)
})

test('already created drafts are not processed or notified again', async () => {
  const events: string[] = []
  const dependencies = makeDependencies(events)
  dependencies.hasExistingDraft = async () => true
  assert.equal(await processTelegramMessage(voice, dependencies), 'processed')
  assert.deepEqual(events, [])
})