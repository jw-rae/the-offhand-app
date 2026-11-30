import { randomBytes } from 'node:crypto'
import type { DraftLength, DraftOptions, DraftTone, TelegramKeyboard } from './assistant'
import type { TelegramCallback, TelegramMessage } from './webhook'

type Stage = 'idle' | 'transcribing' | 'tone' | 'length' | 'confirm' | 'processing' | 'done' | 'rewrite'
export type Conversation = {
    stage: Stage
    token: string
    seen: number[]
    brief?: string
    tone?: DraftTone
    length?: DraftLength
    originalPostId?: number
    lastPostId?: number
    lastTitle?: string
    processingUpdateId?: number
    startedAt?: number
}
export type StoredConversation = { revision: number; state: Conversation }
export type ConversationStore = {
    load: (userId: number) => Promise<StoredConversation | null>
    save: (userId: number, expectedRevision: number | null, state: Conversation) => Promise<number | null>
}
type Draft = { id: string | number; title: string }
export type ConversationDependencies = {
    store: ConversationStore
    transcribe: (fileId: string) => Promise<string>
    findDraft: (updateId: number) => Promise<Draft | null | undefined>
    createDraft: (updateId: number, brief: string, options: DraftOptions) => Promise<Draft>
    sendMessage: (text: string, keyboard?: TelegramKeyboard) => Promise<void>
    notifyDraft: (draft: Draft, keyboard: TelegramKeyboard) => Promise<void>
    answerCallback: (callbackId: string) => Promise<void>
    logFailure: (stage: string) => void
}

// Voice retrieval and transcription can together take more than seven minutes.
const LEASE_MS = 10 * 60 * 1000
const TONES: DraftTone[] = ['natural', 'witty', 'formal']
const LENGTHS: DraftLength[] = ['short', 'medium', 'long']

function newToken(): string {
    return randomBytes(8).toString('hex')
}

function button(revision: number, state: Conversation, text: string, action: string) {
    return { text, callback_data: `d:${state.token}:${revision}:${action}` }
}

function view(current: StoredConversation | null): { text: string; keyboard?: TelegramKeyboard } {
    if (!current) return { text: 'Send a writing brief or a voice note up to 60 seconds to get started.' }
    const { state, revision } = current
    const make = (text: string, action: string) => button(revision, state, text, action)
    switch (state.stage) {
        case 'tone':
            return { text: 'Choose a tone for this draft:', keyboard: [[make('Natural', 'tn'), make('Witty', 'tw'), make('Formal', 'tf')], [make('Cancel', 'cancel')]] }
        case 'length':
            return { text: `Tone: ${state.tone}. Choose a target length:`, keyboard: [[make('Short (~300 words)', 'ls')], [make('Medium (~600 words)', 'lm')], [make('Long (~1,000 words)', 'll')], [make('Cancel', 'cancel')]] }
        case 'confirm':
            return { text: `Ready to ${state.originalPostId ? 'create a separate rewritten draft' : 'create a draft'}?\nTone: ${state.tone}\nLength: ${state.length}\nNothing will be published.`, keyboard: [[make('Create draft', 'create')], [make('Change tone', 'tone'), make('Change length', 'length')], [make('Cancel', 'cancel')]] }
        case 'rewrite':
            return { text: 'What would you like changed? Send your rewrite instructions as text or a voice note up to 60 seconds. I’ll create a separate draft.' }
        case 'transcribing':
            return { text: 'I’m transcribing your voice note. Please wait.' }
        case 'processing':
            return { text: 'I’m creating your draft. Please wait.' }
        case 'done':
            return { text: 'Your draft is ready. You can request a separate rewrite or send a new brief.', keyboard: [[make('Rewrite this', 'rewrite')]] }
        default:
            return { text: 'Send a new writing brief or a voice note up to 60 seconds.', ...(state.lastPostId ? { keyboard: [[make('Rewrite last draft', 'rewrite')]] } : {}) }
    }
}

function seen(state: Conversation, updateId: number): number[] {
    return [...state.seen.filter((id) => id !== updateId), updateId].slice(-64)
}

function cleanState(state: Conversation, stage: Stage, updateId: number): Conversation {
    return {
        stage,
        token: newToken(),
        seen: seen(state, updateId),
        ...(state.lastPostId ? { lastPostId: state.lastPostId, lastTitle: state.lastTitle } : {}),
    }
}

export async function processConversation(
    update: TelegramMessage | TelegramCallback,
    deps: ConversationDependencies,
): Promise<void> {
    const { userId, updateId } = update
    async function send(text: string, keyboard?: TelegramKeyboard) {
        try { await deps.sendMessage(text, keyboard) } catch { deps.logFailure('notification') }
    }
    async function present(current: StoredConversation | null) {
        const message = view(current)
        if (current?.state.stage === 'done' && current.state.lastPostId && current.state.lastTitle && message.keyboard) {
            try {
                await deps.notifyDraft({ id: current.state.lastPostId, title: current.state.lastTitle }, message.keyboard)
            } catch { deps.logFailure('draft notification') }
            return
        }
        await send(message.text, message.keyboard)
    }
    async function save(current: StoredConversation | null, state: Conversation): Promise<StoredConversation | null> {
        const revision = await deps.store.save(userId, current?.revision ?? null, state)
        return revision === null ? null : { revision, state }
    }
    async function completed(current: StoredConversation, draft: Draft): Promise<StoredConversation | null> {
        const id = Number(draft.id)
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid draft ID')
        return save(current, {
            stage: 'done', token: current.state.token, seen: current.state.seen,
            lastPostId: id, lastTitle: draft.title,
        })
    }

    if (update.kind === 'callback') {
        try { await deps.answerCallback(update.callbackId) } catch { deps.logFailure('callback acknowledgment') }
    }

    let current = await deps.store.load(userId)
    // Recover a request interrupted after reserving the session. A created post is
    // looked up before a new attempt so a lost response doesn't create a second draft.
    if (current && (current.state.stage === 'processing' || current.state.stage === 'transcribing') &&
        current.state.startedAt && Date.now() - current.state.startedAt > LEASE_MS) {
        const old = current
        const existing = old.state.stage === 'processing' && old.state.processingUpdateId !== undefined
            ? await deps.findDraft(old.state.processingUpdateId) : null
        const recovered = existing
            ? await completed(old, existing)
            : await save(old, old.state.stage === 'processing'
                ? { ...old.state, stage: 'confirm', processingUpdateId: undefined, startedAt: undefined }
                : { ...old.state, stage: old.state.originalPostId ? 'rewrite' : 'idle', startedAt: undefined, processingUpdateId: undefined })
        current = recovered ?? await deps.store.load(userId)
        if (existing && recovered) await send('Your earlier request completed; your draft is ready in the admin.')
    }

    if (current?.state.seen.includes(updateId)) {
        await present(current)
        return
    }
    const state: Conversation = current?.state ?? { stage: 'idle', token: newToken(), seen: [] }
    if (state.stage === 'processing' || state.stage === 'transcribing') {
        if (update.kind !== 'callback') await send('Your new message was not saved; please send it again when the current request finishes.')
        await present(current)
        return
    }

    if (update.kind === 'callback') {
        const match = /^d:([0-9a-f]{16}):(\d+):([a-z]+)$/.exec(update.data)
        if (!match || !current || match[1] !== state.token || Number(match[2]) !== current.revision) {
            await send('That button is out of date. Here are your current options:')
            await present(current)
            return
        }
        const action = match[3]
        let next: Conversation | undefined
        if (action === 'cancel') next = cleanState(state, 'idle', updateId)
        else if (action === 'rewrite' && state.lastPostId) {
            next = { ...cleanState(state, 'rewrite', updateId), originalPostId: state.lastPostId }
        } else if (state.stage === 'tone' && ['tn', 'tw', 'tf'].includes(action)) {
            next = { ...state, stage: 'length', tone: TONES[['tn', 'tw', 'tf'].indexOf(action)], seen: seen(state, updateId) }
        } else if (state.stage === 'length' && ['ls', 'lm', 'll'].includes(action)) {
            next = { ...state, stage: 'confirm', length: LENGTHS[['ls', 'lm', 'll'].indexOf(action)], seen: seen(state, updateId) }
        } else if (state.stage === 'confirm' && action === 'tone') {
            next = { ...state, stage: 'tone', seen: seen(state, updateId) }
        } else if (state.stage === 'confirm' && action === 'length') {
            next = { ...state, stage: 'length', seen: seen(state, updateId) }
        } else if (state.stage === 'confirm' && action === 'create' && state.brief && state.tone && state.length) {
            next = { ...state, stage: 'processing', seen: seen(state, updateId), processingUpdateId: updateId, startedAt: Date.now() }
        }
        if (!next) {
            await send('That option is no longer available.')
            await present(current)
            return
        }
        const saved = await save(current, next)
        if (!saved) {
            await send('The conversation has changed. Here are your current options:')
            await present(await deps.store.load(userId))
            return
        }
        if (next.stage !== 'processing') {
            await present(saved)
            return
        }
        await send('Thanks — I’m writing your draft now. Nothing will be published.')
        try {
            const draft = await deps.findDraft(updateId) ?? await deps.createDraft(updateId, next.brief!, {
                tone: next.tone!, length: next.length!, ...(next.originalPostId ? { originalPostId: next.originalPostId } : {}),
            })
            const done = await completed(saved, draft)
            if (done) {
                try { await deps.notifyDraft(draft, view(done).keyboard!) } catch { deps.logFailure('draft notification') }
            }
        } catch {
            deps.logFailure('drafting')
            // The write may have succeeded even if its response was lost.
            const existing = await deps.findDraft(updateId)
            if (existing) {
                const done = await completed(saved, existing)
                if (done) {
                    try { await deps.notifyDraft(existing, view(done).keyboard!) } catch { deps.logFailure('draft notification') }
                }
            } else {
                const retry = await save(saved, { ...next, stage: 'confirm', processingUpdateId: undefined, startedAt: undefined })
                await send('Sorry, I couldn’t create that draft. You can try again using the button below.')
                await present(retry ?? await deps.store.load(userId))
            }
        }
        return
    }

    const text = update.kind === 'text' ? update.text.trim() : ''
    if (/^\/options(?:@\w+)?$/i.test(text)) {
        await present(current)
        return
    }
    if (/^\/cancel(?:@\w+)?$/i.test(text)) {
        const saved = await save(current, cleanState(state, 'idle', updateId))
        await present(saved ?? await deps.store.load(userId))
        return
    }
    if (/^(?:\/rewrite(?:@\w+)?|rewrite(?: this)?[.!]?)$/i.test(text)) {
        if (!state.lastPostId) {
            await send('There is no previous draft in this conversation to rewrite. Send a new brief first.')
            return
        }
        const saved = await save(current, { ...cleanState(state, 'rewrite', updateId), originalPostId: state.lastPostId })
        await present(saved ?? await deps.store.load(userId))
        return
    }
    if (update.kind === 'text' && text.startsWith('/')) {
        await send('Unknown command. Use /help for instructions or /options for your current choices.')
        return
    }

    const isRewrite = ['rewrite', 'tone', 'length', 'confirm'].includes(state.stage) && Boolean(state.originalPostId)
    const initial = {
        ...cleanState(state, update.kind === 'voice' ? 'transcribing' : 'tone', updateId),
        ...(isRewrite ? { originalPostId: state.originalPostId } : {}),
        ...(update.kind === 'text' ? { brief: text } : { startedAt: Date.now(), processingUpdateId: updateId }),
    } satisfies Conversation
    const saved = await save(current, initial)
    if (!saved) {
        await send('The conversation has changed. Please send your message again.')
        await present(await deps.store.load(userId))
        return
    }
    if (update.kind === 'text') {
        await present(saved)
        return
    }
    await send('Voice note received. I’m transcribing it now.')
    try {
        const transcript = (await deps.transcribe(update.fileId)).trim()
        if (!transcript) throw new Error('Empty transcript')
        const ready = await save(saved, { ...initial, stage: 'tone', brief: transcript, startedAt: undefined, processingUpdateId: undefined })
        if (ready) {
            // Telegram messages are limited to 4096 characters; retain the full transcript in the session.
            const preview = transcript.slice(0, 3000).replace(/[\uD800-\uDBFF]$/, '')
            const truncated = preview.length < transcript.length ? '\n\n[Preview shortened; the full transcript will be used.]' : ''
            await send(`Transcription complete:\n\n${preview}${truncated}\n\nTo correct this, send the complete corrected text before choosing a tone.`)
            await present(ready)
        } else {
            await send('The conversation changed while I was transcribing. Please send your voice note again.')
            await present(await deps.store.load(userId))
        }
    } catch {
        deps.logFailure('transcription')
        const reset = await save(saved, { ...cleanState(initial, isRewrite ? 'rewrite' : 'idle', updateId), ...(isRewrite ? { originalPostId: state.originalPostId } : {}) })
        await send('Sorry, I couldn’t transcribe that voice note. Please send it again or use text.')
        if (reset) await present(reset)
    }
}