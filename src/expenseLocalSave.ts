import type { ExpenseRecord } from './ExpenseTracker'
import {
  getReceiptPath,
  getReplacementReceiptPath,
  getThumbnailPath,
} from './receiptMediaPaths.ts'

export type LocalExpenseRecord = {
  id: string
  expense: ExpenseRecord
  updatedAt: string
  deleted: boolean
  receiptPath: string | null
  thumbnailPath: string | null
  receiptUploadPending: boolean
  thumbnailUploadPending: boolean
}

type ExpenseRecordStore = Pick<IDBObjectStore, 'get' | 'put'>

const nextTimestamp = (previous?: string) => {
  const previousTimestamp = previous ? Date.parse(previous) : 0
  return new Date(Math.max(Date.now(), Number.isFinite(previousTimestamp) ? previousTimestamp + 1 : 0)).toISOString()
}

export const getChangedExpenseRecords = (
  nextExpenses: ExpenseRecord[],
  previousExpenses: ExpenseRecord[],
) => {
  const previousById = new Map(previousExpenses.map((expense) => [expense.id, expense]))
  return nextExpenses.filter((expense) => previousById.get(expense.id) !== expense)
}

export const sameExpenseRecord = (first: ExpenseRecord, second: ExpenseRecord) => {
  if (first === second) return true
  const keys = new Set([...Object.keys(first), ...Object.keys(second)])
  return [...keys].every((key) => first[key as keyof ExpenseRecord] === second[key as keyof ExpenseRecord])
}

export const writeExpenseRecord = (
  records: ExpenseRecordStore,
  outbox: ExpenseRecordStore,
  expense: ExpenseRecord,
  saved?: LocalExpenseRecord,
) => {
  const receiptChanged = Boolean(expense.attachmentData)
    && expense.attachmentData !== saved?.expense.attachmentData
  let receiptPath = saved?.receiptPath ?? expense.receiptPath ?? null
  if (receiptChanged) {
    receiptPath = saved?.receiptPath
      ? getReplacementReceiptPath(expense.id)
      : getReceiptPath(expense.id)
  } else if (!receiptPath && expense.attachmentData) {
    receiptPath = getReceiptPath(expense.id)
  }
  const thumbnailPath = receiptPath ? getThumbnailPath(receiptPath) : null
  const localExpense: ExpenseRecord = {
    ...expense,
    receiptPath,
    attachmentAvailable: Boolean(receiptPath || expense.attachmentData),
  }
  if (saved && !saved.deleted && JSON.stringify(saved.expense) === JSON.stringify(localExpense)) return false

  const localRecord: LocalExpenseRecord = {
    id: expense.id,
    expense: localExpense,
    updatedAt: nextTimestamp(saved?.updatedAt),
    deleted: false,
    receiptPath,
    thumbnailPath,
    receiptUploadPending: receiptChanged || Boolean(saved?.receiptUploadPending),
    thumbnailUploadPending: (receiptChanged || Boolean(saved?.thumbnailUploadPending))
      && Boolean(expense.thumbnailData && expense.attachmentType.startsWith('image/')),
  }
  records.put(localRecord)
  outbox.put(localRecord)
  return true
}

export const writeDeletedExpenseRecord = (
  records: ExpenseRecordStore,
  outbox: ExpenseRecordStore,
  expense: ExpenseRecord,
  saved?: LocalExpenseRecord,
) => {
  const localRecord: LocalExpenseRecord = {
    id: expense.id,
    expense: saved?.expense ?? expense,
    updatedAt: nextTimestamp(saved?.updatedAt),
    deleted: true,
    receiptPath: saved?.receiptPath ?? null,
    thumbnailPath: saved?.thumbnailPath ?? null,
    receiptUploadPending: false,
    thumbnailUploadPending: false,
  }
  records.put(localRecord)
  outbox.put(localRecord)
}

export const queueExpenseChanges = (
  records: ExpenseRecordStore,
  outbox: ExpenseRecordStore,
  changedExpenses: ExpenseRecord[],
  deletedExpenses: ExpenseRecord[],
) => {
  changedExpenses.forEach((expense) => {
    const request = records.get(expense.id)
    request.onsuccess = () => writeExpenseRecord(
      records,
      outbox,
      expense,
      request.result as LocalExpenseRecord | undefined,
    )
  })

  deletedExpenses.forEach((expense) => {
    const request = records.get(expense.id)
    request.onsuccess = () => writeDeletedExpenseRecord(
      records,
      outbox,
      expense,
      request.result as LocalExpenseRecord | undefined,
    )
  })
}
