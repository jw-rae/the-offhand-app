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

test('callback queries must come from an authorized user in their private chat', () => {
  const callback = {
    update_id: 500,
    callback_query: {
      id: 'callback-id', from: { id: 456, is_bot: false },
      message: { chat: { id: 456, type: 'private' } }, data: 'd:0123456789abcdef:1:tn',
    },
  }
  assert.deepEqual(parseAllowedMessage(callback, { '456': 1 }), {
    kind: 'callback', updateId: 500, userId: 456, callbackId: 'callback-id', data: callback.callback_query.data,
  })
  assert.equal(parseAllowedMessage(callback, { '789': 1 }), null)
  assert.equal(parseAllowedMessage({ ...callback, callback_query: { ...callback.callback_query, from: { id: 456, is_bot: true } } }, { '456': 1 }), null)
  assert.equal(parseAllowedMessage({ ...callback, callback_query: { ...callback.callback_query, message: { chat: { id: 456, type: 'group' } } } }, { '456': 1 }), null)
  assert.equal(parseAllowedMessage({ ...callback, callback_query: { ...callback.callback_query, message: { chat: { id: 789, type: 'private' } } } }, { '456': 1 }), null)
  assert.equal(parseAllowedMessage({ ...callback, callback_query: { ...callback.callback_query, data: 'x'.repeat(65) } }, { '456': 1 }), null)
})

test('rewriting passes original content and preferences but creates a separate owned draft', async (t) => {
  const config = {
    botToken: 'bot-token', foundryEndpoint: 'https://foundry.example.com', foundryDeployment: 'writer',
    foundryApiKey: 'key', speechEndpoint: 'https://speech.example.com', speechKey: 'key', speechLanguage: 'en-US',
  }
  let prompt: { role: string; content: string }[] = []
  let created: Record<string, unknown> | undefined
  let findPostArgs: Record<string, unknown> | undefined
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    prompt = (JSON.parse(String(init?.body)) as { messages: typeof prompt }).messages
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      title: 'The Same Title', description: 'Description', blocks: [{ type: 'paragraph', text: 'Rewritten.' }],
    }) } }] })
  })
  const payload = {
    findByID: async (args: { collection: string }) => {
      if (args.collection === 'users') return { id: 1, role: 'author' }
      findPostArgs = args
      return { id: 10, title: 'The Same Title', author: 1, _status: 'published', description: 'Old',
        content: { root: { children: [{ type: 'paragraph', children: [{ type: 'text', text: 'Original article.' }] }] } } }
    },
    create: async ({ data }: { data: Record<string, unknown> }) => { created = data; return { id: 11, ...data } },
  } as unknown as BasePayload
  await createTelegramDraft(payload, { kind: 'text', userId: 456, updateId: 999, text: 'Make it punchier' }, 1, null, config,
    { tone: 'witty', length: 'short', originalPostId: 10 })
  assert.match(prompt[0].content, /witty tone.*300 words/)
  assert.match(prompt[0].content, /rewrite instructions/)
  const source = JSON.parse(prompt[1].content)
  assert.equal(source.originalContent, 'Original article.')
  assert.equal(source.rewriteInstructions, 'Make it punchier')
  assert.equal(findPostArgs?.overrideAccess, false)
  assert.equal(findPostArgs?.draft, true)
  assert.equal(created?.slug, 'the-same-title-999')
  assert.equal(created?._status, 'draft')
  assert.equal(created?.author, 1)
})

test('rewrites reject posts owned by a different author before calling Foundry', async (t) => {
  const config = {
    botToken: 'token', foundryEndpoint: 'https://foundry.example.com', foundryDeployment: 'writer',
    foundryApiKey: 'key', speechEndpoint: 'https://speech.example.com', speechKey: 'key', speechLanguage: 'en-US',
  }
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not call Foundry') })
  const payload = {
    findByID: async ({ collection }: { collection: string }) => collection === 'users'
      ? { id: 1, role: 'editor' } : { id: 10, author: 2, _status: 'draft' },
  } as unknown as BasePayload
  await assert.rejects(createTelegramDraft(payload, { kind: 'text', userId: 456, updateId: 10, text: 'Rewrite' }, 1, null, config,
    { tone: 'natural', length: 'medium', originalPostId: 10 }), /not owned/)
  assert.equal(fetchMock.mock.callCount(), 0)
})