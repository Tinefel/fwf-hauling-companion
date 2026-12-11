import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertAccountantExportIntegrity,
  getExpensesForQuarter,
  getQuarterDateRange,
  getReceiptPathsForExport,
  getUniqueReceiptFilename,
  mapWithConcurrency,
  validateOriginalReceipt,
} from '../src/accountantExport.ts'

test('quarter boundaries work for all quarters and future years', () => {
  assert.deepEqual(getQuarterDateRange('Q1', '2026'), { start: '2026-01-01', end: '2026-04-01' })
  assert.deepEqual(getQuarterDateRange('Q2', '2026'), { start: '2026-04-01', end: '2026-07-01' })
  assert.deepEqual(getQuarterDateRange('Q3', '2026'), { start: '2026-07-01', end: '2026-10-01' })
  assert.deepEqual(getQuarterDateRange('Q4', '2026'), { start: '2026-10-01', end: '2027-01-01' })

  const expenses = [
    { date: '2034-01-01' },
    { date: '2034-04-01' },
    { date: '2034-07-01' },
    { date: '2034-10-01' },
    { date: '2035-01-01' },
    { date: 'not-a-date' },
  ]
  const isValidDate = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date)
  for (const [quarter, expected] of [
    ['Q1', ['2034-01-01']],
    ['Q2', ['2034-04-01']],
    ['Q3', ['2034-07-01']],
    ['Q4', ['2034-10-01']],
  ]) {
    assert.deepEqual(
      getExpensesForQuarter(expenses, quarter, '2034', isValidDate).map(({ date }) => date),
      expected,
    )
  }
  assert.deepEqual(getExpensesForQuarter([], 'Q4', '2034', () => true), [])
})

test('bounded receipt processing limits active work and preserves result order', async () => {
  let active = 0
  let maximumActive = 0
  const results = await mapWithConcurrency([0, 1, 2, 3, 4, 5, 6], 3, async (value) => {
    active += 1
    maximumActive = Math.max(maximumActive, active)
    await new Promise((resolve) => setTimeout(resolve, (6 - value) * 2))
    active -= 1
    return value * 2
  })

  assert.equal(maximumActive, 3)
  assert.deepEqual(results, [0, 2, 4, 6, 8, 10, 12])
  await assert.rejects(mapWithConcurrency([], 0, async () => undefined), /positive integer/)
})

test('receipt references distinguish modern, legacy, and no-receipt expenses', () => {
  assert.deepEqual(
    getReceiptPathsForExport({ id: 'modern-id', receiptPath: 'modern-id/receipts/original' }),
    ['modern-id/receipts/original'],
  )
  assert.deepEqual(
    getReceiptPathsForExport({ id: 'legacy-id', attachmentName: 'receipt.jpg' }),
    ['legacy-id/receipt'],
  )
  assert.deepEqual(getReceiptPathsForExport({ id: 'no-receipt-id' }), [])
})

test('duplicate receipt filenames receive collision-free suffixes', () => {
  const names = new Set()
  const first = getUniqueReceiptFilename('2026-01-02', 'Fuel Stop', 'receipt.jpg', 'image/jpeg', names)
  const second = getUniqueReceiptFilename('2026-01-02', 'Fuel Stop', 'receipt.jpg', 'image/jpeg', names)
  const third = getUniqueReceiptFilename('2026-01-02', 'Fuel Stop', 'RECEIPT.JPG', 'image/jpeg', names)
  assert.deepEqual([first, second, third], [
    '2026-01-02_Fuel-Stop.jpg',
    '2026-01-02_Fuel-Stop_2.jpg',
    '2026-01-02_Fuel-Stop_3.JPG',
  ])
})

test('original receipt validation rejects empty and malformed files', async () => {
  await assert.rejects(
    validateOriginalReceipt(new Blob([]), 'image/jpeg', 'receipt.jpg'),
    /empty/,
  )
  await assert.rejects(
    validateOriginalReceipt(new Blob(['not a jpeg']), 'image/jpeg', 'receipt.jpg'),
    /invalid file signature/,
  )
  await assert.doesNotReject(
    validateOriginalReceipt(new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0x00])]), 'image/jpeg', 'receipt.jpg'),
  )
  await assert.doesNotReject(
    validateOriginalReceipt(new Blob(['%PDF-1.7']), 'application/pdf', 'receipt.pdf'),
  )
})

test('export integrity accepts expense-only quarters and rejects incomplete or mismatched packages', () => {
  const shared = {
    expenseCount: 2,
    expenseRowCount: 2,
    referencedExpenseIds: [],
    packagedExpenseIds: [],
    expectedReceiptLinks: [],
    actualReceiptLinks: [],
    archiveEntryNames: ['Expense_Report.xlsx'],
    worksheetNames: ['Individual Expenses', 'Category Summary', 'Quarterly Tax Summary'],
  }
  assert.doesNotThrow(() => assertAccountantExportIntegrity(shared))
  assert.doesNotThrow(() => assertAccountantExportIntegrity({
    ...shared,
    referencedExpenseIds: ['expense-1'],
    packagedExpenseIds: ['expense-1'],
    expectedReceiptLinks: [{ expenseId: 'expense-1', target: 'Original_Receipts/receipt.jpg' }],
    actualReceiptLinks: [{ expenseId: 'expense-1', target: 'Original_Receipts/receipt.jpg' }],
    archiveEntryNames: ['Expense_Report.xlsx', 'Original_Receipts/receipt.jpg'],
  }))
  assert.doesNotThrow(() => assertAccountantExportIntegrity({
    ...shared,
    expenseCount: 0,
    expenseRowCount: 0,
  }))

  assert.throws(() => assertAccountantExportIntegrity({
    ...shared,
    referencedExpenseIds: ['missing-receipt'],
  }), /exactly one original/)

  assert.throws(() => assertAccountantExportIntegrity({
    ...shared,
    referencedExpenseIds: ['expense-1'],
    packagedExpenseIds: ['expense-1'],
    expectedReceiptLinks: [{ expenseId: 'expense-1', target: 'Original_Receipts/receipt.jpg' }],
    actualReceiptLinks: [{ expenseId: 'expense-1', target: 'Original_Receipts/other.jpg' }],
    archiveEntryNames: ['Expense_Report.xlsx', 'Original_Receipts/receipt.jpg'],
  }), /hyperlink/)
})
