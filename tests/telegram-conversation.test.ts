import assert from 'node:assert/strict'
import test from 'node:test'
import { processConversation } from '../src/lib/telegram/conversation'
import type { ConversationDependencies, ConversationStore, StoredConversation } from '../src/lib/telegram/conversation'
import type { TelegramKeyboard } from '../src/lib/telegram/assistant'
import type { TelegramCallback } from '../src/lib/telegram/webhook'

function harness() {
    let current: StoredConversation | null = null
    let nextUpdate = 1
    const messages: { text: string; keyboard?: TelegramKeyboard }[] = []
    const drafts: { updateId: number; brief: string; options: unknown }[] = []
    const notifications: number[] = []
    const acknowledgments: string[] = []
    const store: ConversationStore = {
        load: async () => current ? structuredClone(current) : null,
        save: async (_userId, revision, state) => {
            if ((current?.revision ?? null) !== revision) return null
            current = { revision: (revision ?? 0) + 1, state: structuredClone(state) }
            return current.revision
        },
    }
    const deps: ConversationDependencies = {
        store,
        transcribe: async () => 'Spoken brief',
        findDraft: async () => null,
        createDraft: async (updateId, brief, options) => {
            drafts.push({ updateId, brief, options })
            return { id: drafts.length, title: 'The Draft' }
        },
        sendMessage: async (text, keyboard) => { messages.push({ text, keyboard }) },
        notifyDraft: async (draft, keyboard) => {
            notifications.push(Number(draft.id))
            messages.push({ text: `Draft created: ${draft.title}`, keyboard })
        },
        answerCallback: async (id) => { acknowledgments.push(id) },
        logFailure: () => { },
    }
    function lastButton(text: string): string {
        const buttons = messages.at(-1)?.keyboard?.flat() ?? []
        const result = buttons.find((item) => item.text.includes(text))
        assert.ok(result, `Missing button ${text}: ${JSON.stringify(messages.at(-1))}`)
        return result.callback_data
    }
    async function message(text: string) {
        await processConversation({ kind: 'text', updateId: nextUpdate++, userId: 456, text }, deps)
    }
    async function voice() {
        await processConversation({ kind: 'voice', updateId: nextUpdate++, userId: 456, fileId: 'voice-file', duration: 30 }, deps)
    }
    async function click(data: string) {
        const updateId = nextUpdate++
        await processConversation({ kind: 'callback', userId: 456, updateId, callbackId: `cb-${updateId}`, data }, deps)
    }
    return { deps, messages, drafts, notifications, acknowledgments, store, message, voice, click, lastButton }
}

test('requires tone, length and confirmation before creating a draft', async () => {
    const h = harness()
    await h.message('A brief about gardens')
    assert.equal(h.drafts.length, 0)
    await h.click(h.lastButton('Witty'))
    await h.click(h.lastButton('Short'))
    assert.equal(h.drafts.length, 0)
    assert.match(h.messages.at(-1)?.text ?? '', /Nothing will be published/)
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts.length, 1)
    assert.equal(h.drafts[0].brief, 'A brief about gardens')
    assert.deepEqual(h.drafts[0].options, { tone: 'witty', length: 'short' })
    assert.deepEqual(h.notifications, [1])
    assert.equal(h.acknowledgments.length, 3)
})

test('voice notes are transcribed before choosing options, not drafted automatically', async () => {
    const h = harness()
    await h.voice()
    assert.ok(h.messages.some((item) => /transcribing/.test(item.text)))
    assert.ok(h.messages.some((item) => /Transcription complete/.test(item.text)))
    assert.ok(h.messages.some((item) => item.text.includes('Spoken brief') && item.text.includes('corrected text')))
    assert.equal(h.drafts.length, 0)
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Medium'))
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts[0].brief, 'Spoken brief')
})

test('long transcript previews stay within Telegram limits while the full transcript is used', async () => {
    const h = harness()
    const transcript = 'A'.repeat(5000)
    h.deps.transcribe = async () => transcript
    await h.voice()
    const preview = h.messages.find((item) => item.text.startsWith('Transcription complete:'))
    assert.ok(preview)
    assert.ok(preview.text.length < 4096)
    assert.match(preview.text, /Preview shortened/)
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts[0].brief, transcript)
})

test('correcting a rewrite transcript keeps the original draft context', async () => {
    const h = harness()
    await h.message('Original brief')
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    await h.click(h.lastButton('Create draft'))
    await h.click(h.lastButton('Rewrite this'))
    await h.voice()
    await h.message('Corrected rewrite instructions')
    await h.click(h.lastButton('Formal'))
    await h.click(h.lastButton('Short'))
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts[1].brief, 'Corrected rewrite instructions')
    assert.deepEqual(h.drafts[1].options, { tone: 'formal', length: 'short', originalPostId: 1 })
})

test('rewrite uses the latest draft as context and creates a separate post', async () => {
    const h = harness()
    await h.message('Original brief')
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Medium'))
    await h.click(h.lastButton('Create draft'))
    await h.click(h.lastButton('Rewrite this'))
    await h.message('Make the ending sharper')
    await h.click(h.lastButton('Formal'))
    await h.click(h.lastButton('Long'))
    await h.click(h.lastButton('Create draft'))
    assert.deepEqual(h.notifications, [1, 2])
    assert.equal(h.drafts[1].brief, 'Make the ending sharper')
    assert.deepEqual(h.drafts[1].options, { tone: 'formal', length: 'long', originalPostId: 1 })
})

test('stale buttons and repeated deliveries cannot create another draft', async () => {
    const h = harness()
    await h.message('First brief')
    const oldTone = h.lastButton('Natural')
    await h.message('New brief')
    await h.click(oldTone)
    assert.match(h.messages.at(-2)?.text ?? '', /out of date/)
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    const create = h.lastButton('Create draft')
    await h.click(create)
    await h.click(create)
    assert.equal(h.drafts.length, 1)
    assert.equal(h.drafts[0].brief, 'New brief')
})

test('concurrent confirmations reserve the session only once', async () => {
    const h = harness()
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    let calls = 0
    h.deps.createDraft = async () => { calls++; await pending; return { id: 8, title: 'Draft' } }
    await h.message('Brief')
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    const data = h.lastButton('Create draft')
    const a: TelegramCallback = { kind: 'callback', userId: 456, updateId: 50, callbackId: 'one', data }
    const b: TelegramCallback = { ...a, updateId: 51, callbackId: 'two' }
    const first = processConversation(a, h.deps)
    const second = processConversation(b, h.deps)
    // Both requests must reach the reservation before the first can finish.
    await new Promise<void>((resolve) => setImmediate(resolve))
    release()
    await Promise.all([first, second])
    assert.equal(calls, 1)
    assert.deepEqual(h.notifications, [8])
})

test('draft failure preserves choices and exposes a fresh retry button', async () => {
    const h = harness()
    const create = h.deps.createDraft
    h.deps.createDraft = async () => { throw new Error('unavailable') }
    await h.message('Brief')
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Medium'))
    await h.click(h.lastButton('Create draft'))
    assert.ok(h.messages.some((m) => /couldn’t create/.test(m.text)))
    h.deps.createDraft = create
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts.length, 1)
})

test('recovers a created draft after an interrupted request without generating again', async () => {
    const h = harness()
    await h.store.save(456, null, {
        stage: 'processing', token: '0123456789abcdef', seen: [20], brief: 'Brief', tone: 'natural', length: 'short',
        processingUpdateId: 20, startedAt: Date.now() - 11 * 60_000,
    })
    h.deps.findDraft = async (id) => id === 20 ? { id: 99, title: 'Recovered' } : null
    await h.message('/options')
    assert.equal(h.drafts.length, 0)
    assert.deepEqual(h.notifications, [99])
})

test('a transcription error allows a new attempt', async () => {
    const h = harness()
    h.deps.transcribe = async () => { throw new Error('failed') }
    await h.voice()
    assert.ok(h.messages.some((m) => /couldn’t transcribe/.test(m.text)))
    h.deps.transcribe = async () => 'Second try'
    await h.voice()
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    await h.click(h.lastButton('Create draft'))
    assert.equal(h.drafts[0].brief, 'Second try')
})

test('cancel discards a pending brief and old choices', async () => {
    const h = harness()
    await h.message('Private brief')
    const button = h.lastButton('Natural')
    await h.message('/cancel')
    const state = await h.store.load(456)
    assert.equal(state?.state.stage, 'idle')
    assert.equal(state?.state.brief, undefined)
    await h.click(button)
    assert.equal(h.drafts.length, 0)
})

test('notification and callback acknowledgment failures do not stop draft creation', async () => {
    const h = harness()
    await h.message('Brief')
    await h.click(h.lastButton('Natural'))
    await h.click(h.lastButton('Short'))
    const create = h.lastButton('Create draft')
    const notifyDraft = h.deps.notifyDraft
    h.deps.sendMessage = async () => { throw new Error('Telegram unavailable') }
    h.deps.notifyDraft = async () => { throw new Error('Telegram unavailable') }
    h.deps.answerCallback = async () => { throw new Error('Telegram unavailable') }
    await h.click(create)
    assert.equal(h.drafts.length, 1)
    assert.equal((await h.store.load(456))?.state.stage, 'done')
    h.deps.notifyDraft = notifyDraft
    await h.message('/options')
    assert.deepEqual(h.notifications, [1])
})

test('recovers interrupted transcription and processes the next message', async () => {
    const h = harness()
    await h.store.save(456, null, {
        stage: 'transcribing', token: '0123456789abcdef', seen: [20],
        processingUpdateId: 20, startedAt: Date.now() - 11 * 60_000,
    })
    await h.message('New brief after interruption')
    const state = await h.store.load(456)
    assert.equal(state?.state.stage, 'tone')
    assert.equal(state?.state.brief, 'New brief after interruption')
})