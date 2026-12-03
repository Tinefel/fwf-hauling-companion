import assert from 'node:assert/strict'
import test from 'node:test'
import { amountInCents, calculateMissingSubtotal } from '../src/expenseAmounts.ts'

test('calculates subtotal with no PST and treats blank PST as zero', () => {
  assert.equal(calculateMissingSubtotal('', '100.00', '5.00', ''), '95.00')
  assert.equal(amountInCents(''), 0)
})

test('subtracts both taxes when calculating subtotal', () => {
  assert.equal(calculateMissingSubtotal('', '108.50', '5.00', '3.00'), '100.50')
})

test('treats blank GST as zero for the subtotal calculation', () => {
  assert.equal(calculateMissingSubtotal('', '100.00', '', '2.50'), '97.50')
})

test('does not replace an existing subtotal or guess without a total', () => {
  assert.equal(calculateMissingSubtotal('90.00', '100.00', '5.00', ''), '')
  assert.equal(calculateMissingSubtotal('', '', '5.00', ''), '')
})
