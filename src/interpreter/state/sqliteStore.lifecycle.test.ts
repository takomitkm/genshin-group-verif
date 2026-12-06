/**
 * SQLite store lifecycle tests — shutdown protocol, failure handling, and
 * transaction atomicity through the worker boundary.
 *
 * These tests exercise the main-thread ↔ worker protocol directly. Slow or
 * never-responding workers are simulated with fixture worker files (the
 * `workerFile` test hook of createSqliteStore), so the interesting cases are
 * deterministic instead of relying on sleeps.
 */

import type { session } from '../../Domain.gen.js'

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'

import { createSqliteStore } from './sqliteStore.js'
import { makeSession } from './storeContract.js'

/** Fails the whole test instead of hanging node:test forever. */
async function settlesWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
    })
    try {
        return await Promise.race([promise, deadline])
    } finally {
        clearTimeout(timer)
    }
}
async function tempDir(prefix: string): Promise<string> {
    return await mkdtemp(join(tmpdir(), prefix))
}

/** Writes a fixture worker into its own temp dir and returns its path. */
async function fixtureWorker(source: string): Promise<{ dir: string, file: string }> {
    const dir = await tempDir('ggv-worker-fixture-')
    const file = join(dir, 'fixture-worker.mjs')
    await writeFile(file, source, 'utf8')
    return { dir, file }
}

/** A worker that reports ready and then dies on the first real request. */
const CRASHING_WORKER = `
import { parentPort } from 'node:worker_threads'
parentPort.postMessage({ ready: true })
parentPort.on('message', () => {
    process.exit(7)
})
`

/** A worker that reports ready, answers a warmup read, then never replies or acks close. */
const STUCK_WORKER = `
import { parentPort } from 'node:worker_threads'
parentPort.postMessage({ ready: true })
parentPort.on('message', (req) => {
    if (req.op === 'cooldown.check' && req.args?.[0] === 'warmup') {
        parentPort.postMessage({ ok: true, result: false, rid: req.rid })
    }
    // Intentionally swallow every other request, including the close message.
})
`

test('sqlite lifecycle: close() drains an in-flight request before shutting down', async () => {
    const dir = await tempDir('ggv-lifecycle-drain-')
    const path = join(dir, 'state.db')
    const store = createSqliteStore(path)
    try {
        // Create the schema and switch the database to WAL before contending.
        await store.cooldown.apply('warmup', 10_000)

        // Another connection holds the write lock; the store's worker blocks
        // inside the native busy handler for holdMs, so the request below is
        // provably still in flight when close() is called.
        const holdMs = 250
        const locker = new Worker(`
            const { parentPort, workerData } = require('node:worker_threads')
            const { DatabaseSync } = require('node:sqlite')
            const db = new DatabaseSync(workerData.path)
            db.exec('BEGIN IMMEDIATE')
            parentPort.postMessage('locked')
            setTimeout(() => {
                db.exec('COMMIT')
                db.close()
                parentPort.postMessage('released')
            }, workerData.holdMs)
        `, { eval: true, workerData: { path, holdMs } })

        try {
            await new Promise<void>((resolve, reject) => {
                locker.once('message', message => message === 'locked' ? resolve() : undefined)
                locker.once('error', reject)
            })

            const inFlight = store.cooldown.apply('drained', 10_000)
            const closed = store.close()

            // Both the accepted request and the shutdown must settle; the
            // request must win its reply (drain), not a shutdown rejection.
            await settlesWithin(
                Promise.all([inFlight, closed]),
                5_000,
                'close() with an in-flight request',
            )
            await assert.rejects(store.cooldown.check('drained'), /sqlite store is closing/, 'store must reject after close')

            // A clean db.close() checkpoints and removes the WAL sidecars.
            assert.deepEqual((await readdir(dir)).sort(), ['state.db'])
        } finally {
            await locker.terminate()
        }
    } finally {
        await store.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite lifecycle: a request submitted after close() begins rejects deterministically', async () => {
    const store = createSqliteStore(':memory:')
    await store.cooldown.check('before-close')
    const closed = store.close()

    // No sleep: close() flips to the closing state synchronously before its
    // first await, so these calls must reject on the spot.
    await assert.rejects(store.cooldown.check('after-close'), /sqlite store is closing/)
    await assert.rejects(store.session.listAll(), /sqlite store is closing/)
    await settlesWithin(closed, 5_000, 'close()')
})

test('sqlite lifecycle: repeated close() calls share one shutdown (idempotent)', async () => {
    const store = createSqliteStore(':memory:')
    const first = store.close()
    const second = store.close()
    assert.equal(first, second, 'close() must return the same in-flight promise')
    await settlesWithin(Promise.all([first, second]), 5_000, 'double close()')
    // Closing an already-closed store stays a no-op that resolves.
    await settlesWithin(store.close(), 5_000, 'close() after close()')
})

test('sqlite lifecycle: initialisation failure rejects calls and close() stays usable', async () => {
    const dir = await tempDir('ggv-lifecycle-badinit-')
    // A directory cannot be opened as a SQLite database: the worker's
    // DatabaseSync constructor throws before it can announce readiness.
    const badPath = join(dir, 'not-a-database')
    await mkdir(badPath)
    const store = createSqliteStore(badPath)
    try {
        await assert.rejects(
            settlesWithin(store.cooldown.check('never'), 5_000, 'call on failed init'),
            /unable to open|SQLITE|database/i,
        )
        // The store must not be a half-initialized trap: close settles and a
        // second call still rejects instead of hanging.
        await settlesWithin(store.close(), 5_000, 'close() after failed init')
        await assert.rejects(store.cooldown.check('still-never'), /sqlite store is closing|worker/i)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite lifecycle: worker crash with a pending request rejects it explicitly', async () => {
    const { dir, file } = await fixtureWorker(CRASHING_WORKER)
    const store = createSqliteStore(':memory:', { workerFile: file })
    try {
        const inFlight = store.cooldown.check('crash-me')
        await assert.rejects(
            settlesWithin(inFlight, 5_000, 'request on crashing worker'),
            /sqlite worker exited \(code 7\)/,
        )
        // Shutdown after the crash must settle too.
        await settlesWithin(store.close(), 5_000, 'close() after crash')
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite lifecycle: stuck worker is force-terminated at the deadline and pending callers are rejected', async () => {
    const { dir, file } = await fixtureWorker(STUCK_WORKER)
    const store = createSqliteStore(':memory:', { workerFile: file, closeTimeoutMs: 100 })
    try {
        // Establish readiness first (startup is unbounded by closeTimeoutMs on
        // a cold, slow filesystem); the next read is the one that gets stuck.
        await store.cooldown.check('warmup')
        const inFlight = store.cooldown.check('stuck')
        const startedAt = Date.now()
        const closed = store.close()

        await assert.rejects(
            settlesWithin(inFlight, 5_000, 'request on stuck worker'),
            /sqlite store closed while requests were still pending/,
        )
        await settlesWithin(closed, 5_000, 'close() on stuck worker')
        const elapsed = Date.now() - startedAt
        assert.ok(elapsed >= 100, `close() must wait for the deadline (took ${elapsed}ms)`)
        assert.ok(elapsed < 2_000, `close() must not wait forever (took ${elapsed}ms)`)
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite lifecycle: every promise settles when close() races a batch of accepted requests', async () => {
    const dir = await tempDir('ggv-lifecycle-batch-')
    const path = join(dir, 'state.db')
    const store = createSqliteStore(path)
    try {
        const accepted = Array.from({ length: 8 }, (_, i) => store.cooldown.check(`batch-${i}`))
        const closed = store.close()

        const results = await settlesWithin(
            Promise.allSettled([...accepted, closed]),
            5_000,
            'batch close settlement',
        )
        assert.equal(results.length, 9)
        // Accepted requests either resolved normally or were rejected by the
        // shutdown deadline; none may remain pending. In practice this batch
        // is fast enough to drain completely.
        for (const result of results.slice(0, accepted.length)) {
            assert.equal(result.status, 'fulfilled', 'queued reads must drain before shutdown')
        }
        assert.equal(results.at(-1)?.status, 'fulfilled', 'close() must resolve')
    } finally {
        await store.close()
        await rm(dir, { recursive: true, force: true })
    }
})

test('sqlite lifecycle: a failed statement inside a transaction rolls back atomically', async () => {
    const store = createSqliteStore(':memory:')
    try {
        const session = makeSession()
        // The worker inserts the session row and then iterates
        // optionsWithTokens; a non-iterable value throws mid-transaction, so
        // the transaction must roll back instead of leaving a partial row.
        const broken = { ...session, optionsWithTokens: null as unknown as session['optionsWithTokens'] }
        await assert.rejects(store.session.savePending(broken, 10_000), /not iterable/i)

        assert.equal(await store.session.getById(session.id), undefined, 'no partial session row may survive')
        assert.deepEqual(await store.session.listAll(), [])

        // The same connection must remain usable after the rollback.
        await store.session.savePending(session, 10_000)
        assert.equal((await store.session.getById(session.id))?.id, session.id)
    } finally {
        await store.close()
    }
})

test('sqlite lifecycle: close() immediately after creation does not race schema setup', async () => {
    for (let i = 0; i < 5; i++) {
        const store = createSqliteStore(':memory:')
        await settlesWithin(store.close(), 5_000, 'immediate close')
    }
})

test('sqlite lifecycle: a clean close leaves the database readable and unlocked', async () => {
    const dir = await tempDir('ggv-lifecycle-readable-')
    const path = join(dir, 'state.db')
    try {
        const store = createSqliteStore(path)
        const session = makeSession()
        await store.session.savePending(session, 10_000)
        await store.close()

        // The file must be a complete standalone database: no WAL sidecars
        // left behind (proof db.close() ran inside the worker), and a fresh
        // connection can read the committed row.
        assert.deepEqual((await readdir(dir)).sort(), ['state.db'])
        const db = new DatabaseSync(path, { readOnly: true })
        try {
            const row = db.prepare('SELECT data FROM sessions WHERE id = ?').get(session.id) as { data?: string } | undefined
            assert.ok(row?.data, 'committed session must survive a clean close')
        } finally {
            db.close()
        }
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
})
