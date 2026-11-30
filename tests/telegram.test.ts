import assert from 'node:assert/strict'
import test from 'node:test'
import type { BasePayload } from 'payload'
import { createTelegramDraft, notifyTelegramStart } from '../src/lib/telegram/assistant'
import { parseAllowedMessage } from '../src/lib/telegram/webhook'

test('GPT-5 draft requests use max_completion_tokens and create a draft', async (t) => {
  const config = {
    botToken: 'bot-token',
    foundryEndpoint: 'https://foundry.example.com',
    foundryDeployment: 'the-offhand-writer-001',
    foundryApiKey: 'key',
    speechEndpoint: 'https://speech.example.com',
    speechKey: 'speech-key',
    speechLanguage: 'en-US',
  }
  let requestBody: Record<string, unknown> | undefined
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({
      choices: [{ message: { content: JSON.stringify({
        title: 'A draft',
        description: 'A description',
        blocks: [{ type: 'paragraph', text: 'A paragraph.' }],
      }) } }],
    })
  })

  let savedData: Record<string, unknown> | undefined
  const payload = {
    findByID: async () => ({ id: 1, role: 'author' }),
    create: async ({ data }: { data: Record<string, unknown> }) => {
      savedData = data
      return { id: 5, ...data }
    },
  } as unknown as BasePayload

  await createTelegramDraft(
    payload,
    { kind: 'voice', updateId: 123, userId: 456, fileId: 'voice-file', duration: 30 },
    1,
    'A brief dictated by the author.',
    config,
  )

  assert.equal(requestBody?.model, 'the-offhand-writer-001')
  assert.equal(requestBody?.max_completion_tokens, 3000)
  assert.equal(requestBody?.max_tokens, undefined)
  assert.equal(savedData?._status, 'draft')
  assert.equal(savedData?.telegramUpdateId, '123')
  assert.equal(savedData?.author, 1)
})

test('generated titles and descriptions stay within the requested limits', async (t) => {
  const config = {
    botToken: 'bot-token',
    foundryEndpoint: 'https://foundry.example.com',
    foundryDeployment: 'the-offhand-writer-001',
    foundryApiKey: 'key',
    speechEndpoint: 'https://speech.example.com',
    speechKey: 'speech-key',
    speechLanguage: 'en-US',
  }
  let prompt = ''
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
    prompt = body.messages[0].content
    return Response.json({
      choices: [{ message: { content: JSON.stringify({
        title: '  A   Much Longer Article Title With Several Extra Words  ',
        description: `${'A description with several words. '.repeat(12)}Final sentence.`,
        blocks: [{ type: 'paragraph', text: 'Article content.' }],
      }) } }],
    })
  })

  let savedData: Record<string, unknown> | undefined
  const payload = {
    findByID: async () => ({ id: 1, role: 'author' }),
    create: async ({ data }: { data: Record<string, unknown> }) => {
      savedData = data
      return { id: 5, ...data }
    },
  } as unknown as BasePayload

  await createTelegramDraft(
    payload,
    { kind: 'text', updateId: 124, userId: 456, text: 'A brief' },
    1,
    null,
    config,
  )

  assert.match(prompt, /aiming for three words and never exceeding six words/)
  assert.match(prompt, /at most 150 characters/)
  assert.equal(savedData?.title, 'A Much Longer Article Title With')
  assert.ok(String(savedData?.description).length <= 150)
  assert.ok(String(savedData?.description).endsWith('...'))
})

test('voice messages retain their duration for the short-audio limit', () => {
  const update = {
    update_id: 123,
    message: {
      from: { id: 456, is_bot: false },
      chat: { id: 456, type: 'private' },
      voice: { file_id: 'voice-file', duration: 61, file_size: 100 },
    },
  }
  assert.deepEqual(parseAllowedMessage(update, { '456': 1 }), {
    kind: 'voice', updateId: 123, userId: 456, fileId: 'voice-file', duration: 61,
  })
})

test('start message describes the real audio limit', async (t) => {
  let message: Record<string, unknown> | undefined
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    message = JSON.parse(String(init?.body)) as Record<string, unknown>
    return Response.json({ ok: true })
  })

  await notifyTelegramStart(456, 'bot-token')
  assert.equal(message?.chat_id, 456)
  assert.match(String(message?.text), /up to 60 seconds/)
})