import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getChangedExpenseRecords,
  queueExpenseChanges,
  sameExpenseRecord,
} from '../src/expenseLocalSave.ts'

const makeExpense = (id, overrides = {}) => ({
  id,
  merchant: `Merchant ${id}`,
  date: '2026-12-03',
  category: 'Miscellaneous',
  subtotal: '10.00',
  gst: '0.50',
  pst: '',
  total: '10.50',
  invoiceNumber: '',
  description: '',
  paymentMethod: '',
  currency: 'CAD',
  lineItems: '',
  attachmentName: 'receipt.jpg',
  attachmentType: 'image/jpeg',
  attachmentData: '',
  createdAt: '2026-12-03T00:00:00.000Z',
  ...overrides,
})

const makeStore = (initial = []) => {
  const values = new Map(initial.map((record) => [record.id, record]))
  const writes = []
  const reads = []
  return {
    values,
    writes,
    reads,
    get(id) {
      reads.push(id)
      const request = {}
      queueMicrotask(() => {
        request.result = values.get(id)
        request.onsuccess?.()
      })
      return request
    },
    put(record) {
      writes.push(record)
      values.set(record.id, record)
    },
  }
}

test('saving a new receipt selects and writes only the new expense', async () => {
  const existingExpense = makeExpense('existing', {
    attachmentData: 'data:image/jpeg;base64,existing-original',
    thumbnailData: 'data:image/jpeg;base64,existing-thumbnail',
  })
  const existingRecord = {
    id: existingExpense.id,
    expense: existingExpense,
    updatedAt: '2026-12-02T00:00:00.000Z',
    deleted: false,
    receiptPath: 'existing/receipt',
    thumbnailPath: 'existing/thumbnail.jpg',
    receiptUploadPending: false,
    thumbnailUploadPending: false,
  }
  const newExpense = makeExpense('new', {
    attachmentData: 'data:image/jpeg;base64,new-original',
    thumbnailData: 'data:image/jpeg;base64,new-thumbnail',
  })
  const changed = getChangedExpenseRecords([newExpense, existingExpense], [existingExpense])
  const records = makeStore([existingRecord])
  const outbox = makeStore()

  assert.deepEqual(changed, [newExpense])
  queueExpenseChanges(records, outbox, changed, [])
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(records.values.get('existing'), existingRecord)
  assert.deepEqual(records.reads, ['new'])
  assert.equal(records.writes.length, 1)
  assert.equal(outbox.writes.length, 1)
  assert.equal(records.values.get('new').expense.attachmentData, newExpense.attachmentData)
  assert.equal(records.values.get('new').expense.thumbnailData, newExpense.thumbnailData)
  assert.equal(records.values.get('new').receiptPath, 'new/receipt')
  assert.equal(records.values.get('new').thumbnailPath, 'new/thumbnail.jpg')
  assert.equal(records.values.get('new').receiptUploadPending, true)
  assert.equal(records.values.get('new').thumbnailUploadPending, true)
})

test('expense reconciliation avoids serializing receipt data for unchanged records', () => {
  const expense = makeExpense('existing', {
    attachmentData: 'data:image/jpeg;base64,existing-original',
    thumbnailData: 'data:image/jpeg;base64,existing-thumbnail',
  })

  assert.equal(sameExpenseRecord(expense, expense), true)
  assert.equal(sameExpenseRecord(expense, { ...expense }), true)
  assert.equal(sameExpenseRecord(expense, { ...expense, attachmentData: '' }), false)
})

test('retrying the same expense ID does not rewrite an already-saved receipt', async () => {
  const expense = makeExpense('retry', {
    attachmentData: 'data:image/jpeg;base64,original',
    thumbnailData: 'data:image/jpeg;base64,thumbnail',
  })
  const records = makeStore()
  const outbox = makeStore()
  queueExpenseChanges(records, outbox, [expense], [])
  await new Promise((resolve) => setTimeout(resolve, 0))

  const saved = records.values.get(expense.id)
  records.writes.length = 0
  outbox.writes.length = 0

  queueExpenseChanges(records, outbox, [expense], [])
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.equal(records.writes.length, 0)
  assert.equal(outbox.writes.length, 0)
  assert.equal(records.values.get(expense.id), saved)
})

test('deleting one expense reads only that ID and retains its local receipt data', async () => {
  const expense = makeExpense('delete-me', {
    attachmentData: 'data:image/jpeg;base64,original',
    thumbnailData: 'data:image/jpeg;base64,thumbnail',
  })
  const saved = {
    id: expense.id,
    expense,
    updatedAt: '2026-12-03T00:00:00.000Z',
    deleted: false,
    receiptPath: 'delete-me/receipt',
    thumbnailPath: 'delete-me/thumbnail.jpg',
    receiptUploadPending: false,
    thumbnailUploadPending: false,
  }
  const records = makeStore([saved])
  const outbox = makeStore()

  queueExpenseChanges(records, outbox, [], [expense])
  await new Promise((resolve) => setTimeout(resolve, 0))

  const deleted = records.values.get(expense.id)
  assert.deepEqual(records.reads, [expense.id])
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.expense.attachmentData, expense.attachmentData)
  assert.equal(deleted.expense.thumbnailData, expense.thumbnailData)
  assert.equal(deleted.receiptPath, saved.receiptPath)
  assert.equal(deleted.thumbnailPath, saved.thumbnailPath)
})
