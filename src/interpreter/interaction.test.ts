import type { TelegramClient } from '@mtcute/node'

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    interaction_enforceDecision,
    interaction_presentChallenge,
    interaction_restrictUser,
    interaction_updateStatus,
} from './interaction.js'
import { setRuntime } from './runtime.js'

// `setRuntime()` mutates shared module state, so these tests must stay
// sequential — node:test's default for top-level tests within a file.

test('restrictUser applies an indefinite quarantine and propagates Telegram failure', async () => {
    const failure = new Error('restrict failed')
    let params: Record<string, unknown> | undefined

    setRuntime({
        async restrictChatMember(input: Record<string, unknown>) {
            params = input
            throw failure
        },
    } as unknown as TelegramClient)

    await assert.rejects(
        interaction_restrictUser(-100 as never, 42 as never),
        error => error === failure,
    )
    assert.equal(params?.until, undefined)
    assert.equal((params?.restrictions as Record<string, unknown>).sendMessages, true)
})

test('enforceDecision returns Error and never rejects on Telegram failure', async () => {
    const failure = new Error('ban failed')

    setRuntime({
        async banChatMember() {
            throw failure
        },
    } as unknown as TelegramClient)

    assert.deepStrictEqual(
        await interaction_enforceDecision(-100 as never, 42 as never, 'Punish_soft', 'In_group'),
        { TAG: 'Error', _0: failure.message },
    )
})

test('enforceDecision returns Ok after a successful Telegram mutation', async () => {
    setRuntime({
        async banChatMember() {},
    } as unknown as TelegramClient)

    assert.deepStrictEqual(
        await interaction_enforceDecision(-100 as never, 42 as never, 'Punish_soft', 'In_group'),
        { TAG: 'Ok', _0: undefined },
    )
})

test('presentChallenge sends to the target chat and returns its message location', async () => {
    let destination: number | undefined

    setRuntime({
        async sendText(chatId: number) {
            destination = chatId
            return { id: 777 }
        },
    } as unknown as TelegramClient)

    const location = await interaction_presentChallenge(
        -100 as never,
        42 as never,
        'Traveler',
        'What is the anemo archon\'s name?',
        [['Option A', 'token-a']],
        60,
    )

    assert.equal(destination, -100)
    assert.deepStrictEqual(location, [-100, 777])
})

test('presentChallenge returns undefined when sending to the target chat fails', async () => {
    const failure = new Error('send failed')
    let destination: number | undefined

    setRuntime({
        async sendText(chatId: number) {
            destination = chatId
            throw failure
        },
    } as unknown as TelegramClient)

    assert.equal(
        await interaction_presentChallenge(
            -100 as never,
            42 as never,
            'Traveler',
            'What is the anemo archon\'s name?',
            [['Option A', 'token-a']],
            60,
        ),
        undefined,
    )
    assert.equal(destination, -100)
})

test('updateStatus retries without reply markup when Telegram rejects it', async () => {
    const calls: Array<Record<string, unknown>> = []
    const rejection = Object.assign(new Error('Bad Request: REPLY_MARKUP_INVALID'), {
        text: 'REPLY_MARKUP_INVALID',
    })

    setRuntime({
        async editMessage(params: Record<string, unknown>) {
            calls.push(params)
            if (calls.length === 1) throw rejection
        },
    } as unknown as TelegramClient)

    await interaction_updateStatus([-100, 55], 'Verification closed')

    assert.equal(calls.length, 2)
    assert.deepStrictEqual(calls[0].replyMarkup, { _: 'replyInlineMarkup', rows: [] })
    assert.equal('replyMarkup' in calls[1], false)
    assert.deepStrictEqual(
        calls.map(call => [call.chatId, call.message, call.text]),
        [[-100, 55, 'Verification closed'], [-100, 55, 'Verification closed']],
    )
})

test('updateStatus treats MESSAGE_NOT_MODIFIED as success and does not retry', async () => {
    let calls = 0
    const rejection = Object.assign(new Error('Bad Request: MESSAGE_NOT_MODIFIED'), {
        text: 'MESSAGE_NOT_MODIFIED',
    })

    setRuntime({
        async editMessage() {
            calls += 1
            throw rejection
        },
    } as unknown as TelegramClient)

    await interaction_updateStatus([-100, 55], 'Verification closed')

    assert.equal(calls, 1)
})
