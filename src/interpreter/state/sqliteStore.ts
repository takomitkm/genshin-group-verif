/**
 * SQLite StateStore — node:sqlite (built-in, no native addon), driven from a
 * dedicated Worker thread.
 *
 * node:sqlite exposes only a synchronous API, and a synchronous transaction
 * must run as one uninterrupted event-loop step for the pending-slot
 * replacement and claim invariants to hold against concurrent JS callers.
 * Running that driver on the main thread also means a contended database
 * (busy_timeout = 5000 ms) can block every pending Telegram interaction for
 * up to 5 s. The worker keeps the synchronous driver — with its atomicity —
 * but moves it off the main thread: every store method here only awaits a
 * Promise reply, so a contended SQLite lock delays this backend's callers
 * instead of freezing the whole process.
 *
 * The worker processes its message queue one handler at a time and every
 * multi-statement operation is a single message containing one synchronous
 * transaction, so each operation stays atomic inside the worker — exactly as
 * the previous in-process implementation guaranteed.
 *
 * TTL is an expires_at column: reads filter on it, and a periodic sweep
 * (plus lazy checks) deletes expired rows.
 */

import type { Message_location, Peer_unknown, session } from '../../Domain.gen.js'
import type { StateStore } from './store.js'

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

/**
 * The worker is a zero-dependency plain .mjs (node builtins only): a worker
 * thread does not reliably inherit tsx loader registration, so a .ts worker
 * would need special execArgv in every entry point. Plain ESM needs none —
 * dev loads this file directly, and the production build copies it verbatim
 * into dist/ next to main.mjs (see build.mjs).
 */
const WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'sqliteWorker.mjs')

interface WorkerRequest {
    op: string
    rid: number
    args?: unknown[]
}

interface WorkerReply {
    ok: boolean
    result?: unknown
    error?: string
    rid: number
}

/**
 * Upper bound for the whole graceful shutdown: draining accepted requests
 * (worst case one busy_timeout wait of 5 s) plus the worker's close
 * acknowledgement. Past this the worker is terminated and callers get an
 * explicit error instead of hanging.
 */
const CLOSE_TIMEOUT_MS = 10_000

export interface SqliteStoreOptions {
    /**
     * Test hooks. Production callers use the defaults: the shipped worker
     * next to this module and the CLOSE_TIMEOUT_MS deadline.
     */
    workerFile?: string
    closeTimeoutMs?: number
}

export function createSqliteStore(path: string, options: SqliteStoreOptions = {}): StateStore {
    if (path !== ':memory:') {
        mkdirSync(dirname(path), { recursive: true })
    }

    const worker = new Worker(options.workerFile ?? WORKER_FILE, { workerData: { path } })
    const closeTimeoutMs = options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS

    let nextRid = 0
    let closing = false
    let workerExited = false
    let closePromise: Promise<void> | undefined
    let onCloseAck: ((acknowledged: boolean) => void) | undefined
    const pending = new Map<number, { resolve: (value: unknown) => void, reject: (err: Error) => void }>()

    /**
     * Resolves once the worker announces its schema is ready. The worker's
     * setup (DatabaseSync open + schema + statement preparation) is
     * synchronous, so this only bridges the thread-start latency — without
     * it, an immediate close() could terminate the worker before the schema
     * exists (observed as `no such table: sessions` in tests).
     */
    const ready = new Promise<void>((resolve, reject) => {
        worker.once('message', (msg: { ready?: boolean }) => {
            if (msg?.ready === true) resolve()
        })
        worker.once('error', reject)
        worker.once('exit', code => reject(new Error(`sqlite worker exited before ready (code ${code})`)))
    })
    ready.catch(() => {}) // no unhandled rejection when the worker dies early

    function rejectAllPending(err: Error): void {
        for (const entry of pending.values()) {
            entry.reject(err)
        }
        pending.clear()
    }

    worker.on('message', (reply: WorkerReply | { closed?: boolean }) => {
        if ('closed' in reply && reply.closed === true) {
            onCloseAck?.(true)
            return
        }
        const { rid } = reply as WorkerReply
        const entry = pending.get(rid)
        if (entry === undefined) return
        pending.delete(rid)
        if ((reply as WorkerReply).ok) {
            entry.resolve((reply as WorkerReply).result)
        } else {
            entry.reject(new Error((reply as WorkerReply).error ?? 'sqlite worker op failed'))
        }
    })

    worker.on('error', (err) => {
        // Worker-level failure (e.g. the database cannot be opened) rejects
        // every in-flight request instead of hanging them forever.
        rejectAllPending(err instanceof Error ? err : new Error(String(err)))
        onCloseAck?.(false)
    })

    worker.on('exit', (code) => {
        // A worker can die without an 'error' event (process.exit, OOM kill,
        // terminate()). Pending callers must observe that instead of awaiting
        // a reply that can never arrive. Node delivers all messages posted
        // before exit first, so a graceful close has already drained here.
        // (worker.exitCode is not reliable across Node versions; track it.)
        workerExited = true
        rejectAllPending(new Error(`sqlite worker exited (code ${code})`))
        onCloseAck?.(false)
    })

    function call<T>(op: string, ...args: unknown[]): Promise<T> {
        if (closing) {
            return Promise.reject(new Error('sqlite store is closing'))
        }
        if (workerExited) {
            return Promise.reject(new Error('sqlite worker exited'))
        }
        return ready.then(() => new Promise<T>((resolve, reject) => {
            const rid = nextRid++
            pending.set(rid, { resolve: resolve as (value: unknown) => void, reject })
            const req: WorkerRequest = { op, rid, args }
            try {
                worker.postMessage(req)
            } catch (err) {
                pending.delete(rid)
                reject(err instanceof Error ? err : new Error(String(err)))
            }
        }))
    }

    async function doClose(): Promise<void> {
        // From here on new calls reject deterministically. Requests accepted
        // before this line are already queued in the worker and will drain in
        // FIFO order ahead of the close message below.
        closing = true

        // Bounded wait for schema readiness: a worker stuck before its ready
        // message must not hang close() forever.
        const readyState = await Promise.race([
            ready.then(() => 'ready' as const).catch(() => 'failed' as const),
            new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), closeTimeoutMs)),
        ])
        if (readyState !== 'ready' || workerExited) {
            rejectAllPending(new Error('sqlite store closed before the worker became ready'))
            await worker.terminate()
            return
        }

        // Ask the worker to close the database. The message sits behind every
        // already-accepted request in the worker's queue, so this both drains
        // them and releases the database handle; {closed:true} is the ack.
        const acknowledged = await new Promise<boolean>((resolve) => {
            let settled = false
            let timer: ReturnType<typeof setTimeout>
            const finish = (ok: boolean): void => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                onCloseAck = undefined
                resolve(ok)
            }
            timer = setTimeout(() => finish(false), closeTimeoutMs)
            onCloseAck = finish
            try {
                worker.postMessage({ op: 'close' })
            } catch {
                finish(false)
            }
        })

        if (!acknowledged) {
            // Deadline exceeded or the worker failed mid-shutdown: reject the
            // remaining callers first so they observe the explicit error
            // rather than the raw exit code, then force the worker down.
            rejectAllPending(new Error('sqlite store closed while requests were still pending'))
            await worker.terminate()
            return
        }

        // The worker closed the database and exits once its loop empties;
        // terminate() is an idempotent cleanup for the thread handle.
        await worker.terminate()
        rejectAllPending(new Error('sqlite store closed'))
    }

    return {
        cooldown: {
            check: (key: string) => call<boolean>('cooldown.check', key),
            apply: (key: string, ttlMs: number) => call<void>('cooldown.apply', key, ttlMs),
        },
        session: {
            savePending: (s: session, ttlMs: number) => call<session | undefined>('session.savePending', s, ttlMs),
            getById: (id: string) => call<session | undefined>('session.getById', id),
            findByToken: (token: string) => call<session | undefined>('session.findByToken', token),
            findPending: (lookupKey: string) => call<session | undefined>('session.findPending', lookupKey),
            claim: (id: string) => call<session | undefined>('session.claim', id),
            updateLocation: (id: string, loc: Message_location<Peer_unknown>, ttlMs: number) =>
                call<boolean>('session.updateLocation', id, loc, ttlMs),
            listAll: () => call<session[]>('session.listAll'),
        },
        close() {
            // The StateStore contract makes close() idempotent: repeated calls
            // share one shutdown and all resolve (or reject) together.
            closePromise ??= doClose()
            return closePromise
        },
    }
}
