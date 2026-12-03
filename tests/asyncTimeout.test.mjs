import assert from 'node:assert/strict'
import test from 'node:test'
import { createFetchWithTimeout, withTimeout } from '../src/asyncTimeout.ts'

test('local persistence timeout rejects a save that never settles', async () => {
  await assert.rejects(
    withTimeout(new Promise(() => {}), 10, 'Local save timed out'),
    /Local save timed out/,
  )
})

test('Supabase fetch timeout aborts a slow request with a clear retry message', async () => {
  const timedFetch = createFetchWithTimeout(10, (_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  }))

  await assert.rejects(
    timedFetch('https://example.test'),
    /Supabase request timed out after 1 seconds\. Synchronization will retry automatically\./,
  )
})

test('Supabase fetch preserves ordinary network errors', async () => {
  const timedFetch = createFetchWithTimeout(100, async () => {
    throw new TypeError('Network unavailable')
  })

  await assert.rejects(timedFetch('https://example.test'), /Network unavailable/)
})
