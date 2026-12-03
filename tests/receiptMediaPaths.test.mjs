import assert from 'node:assert/strict'
import test from 'node:test'
import { getReceiptPath, getReplacementReceiptPath, getThumbnailPath } from '../src/receiptMediaPaths.ts'

test('legacy receipt thumbnails use a sibling path without changing the original path', () => {
  const receiptPath = getReceiptPath('expense-123')
  assert.equal(receiptPath, 'expense-123/receipt')
  assert.equal(getThumbnailPath(receiptPath), 'expense-123/thumbnail.jpg')
  assert.equal(receiptPath, 'expense-123/receipt')
})

test('receipt replacements use unique original and thumbnail sidecar paths', () => {
  const firstPath = getReplacementReceiptPath('expense-123')
  const secondPath = getReplacementReceiptPath('expense-123')
  assert.notEqual(firstPath, secondPath)
  assert.match(firstPath, /^expense-123\/receipts\/[0-9a-f-]+$/)
  assert.equal(getThumbnailPath(firstPath), `${firstPath.replace('/receipts/', '/thumbnails/')}.jpg`)
})
