import { ensureAnonymousSession, RECEIPTS_BUCKET, supabase } from './supabase'
import type { ExpenseRecord } from './ExpenseTracker'
import {
  uploadReceiptThumbnailObject,
} from './receiptThumbnailCache'
import { getReceiptPath, getReplacementReceiptPath, getThumbnailPath } from './receiptMediaPaths'

const DATABASE_NAME = 'fwf-hauling-expenses'
const DATABASE_VERSION = 1
const RECORDS_STORE = 'records'
const OUTBOX_STORE = 'outbox'
const EXPENSES_TABLE = 'fwf_expenses'
const REMOTE_PAGE_SIZE = 1000
type LocalRecord = {
  id: string
  expense: ExpenseRecord
  updatedAt: string
  deleted: boolean
  receiptPath: string | null
  thumbnailPath: string | null
  receiptUploadPending: boolean
  thumbnailUploadPending: boolean
}

type RemoteRecord = {
  id: string
  record: Omit<ExpenseRecord, 'attachmentData' | 'thumbnailData' | 'attachmentAvailable' | 'receiptPath'>
  receipt_path: string | null
  deleted: boolean
  updated_at: string
}

type DiagnosticRecord = {
  id: string
  date: string
  total: string
  deleted: boolean
}

export type ExpenseSyncDiagnostic = {
  capturedAt: string
  localRecordCount: number
  localActiveCount: number
  pendingSyncCount: number
  localActiveTotalCents: number
  supabaseVisibleRecordCount: number | null
  supabaseVisibleActiveCount: number | null
  supabaseVisibleActiveTotalCents: number | null
  missingRemotelyCount: number | null
  missingLocallyCount: number | null
  missingEitherSideCount: number | null
  localOnly: { fingerprint: string; pending: boolean }[] | null
  remoteOnly: { fingerprint: string; pending: boolean }[] | null
  sameIdMismatch: { fingerprint: string; pending: boolean }[] | null
  errors: string[]
}

const nextTimestamp = (previous?: string) => {
  const previousTimestamp = previous ? Date.parse(previous) : 0
  return new Date(Math.max(Date.now(), Number.isFinite(previousTimestamp) ? previousTimestamp + 1 : 0)).toISOString()
}

const diagnosticAmountInCents = (value: string) => {
  const normalized = value.trim()
  if (!normalized || !Number.isFinite(Number(normalized))) return 0
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(normalized)
  if (!match) return 0
  const [, sign, integerPart, fractionPart = '', exponentPart = '0'] = match
  const digits = `${integerPart || '0'}${fractionPart}`.replace(/^0+(?=\d)/, '')
  const centsScale = 2 - fractionPart.length + Number(exponentPart)
  let cents: bigint
  if (centsScale >= 0) {
    cents = BigInt(digits) * (10n ** BigInt(centsScale))
  } else {
    const divisor = 10n ** BigInt(-centsScale)
    const amount = BigInt(digits)
    cents = amount / divisor
    if ((amount % divisor) * 2n >= divisor) cents += 1n
  }
  const result = Number(cents) * (sign === '-' ? -1 : 1)
  return Number.isSafeInteger(result) ? result : 0
}

const readDiagnosticRecords = async () => {
  if (typeof indexedDB.databases !== 'function') {
    throw new Error('This browser cannot verify whether the local expense database already exists')
  }
  const databases = await indexedDB.databases()
  if (!databases.some((database) => database.name === DATABASE_NAME)) {
    throw new Error('The local expense database does not exist')
  }

  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME)
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new Error('Could not open the existing local expense database'))
    request.onblocked = () => reject(new Error('The local expense database is blocked'))
  })

  if (!database.objectStoreNames.contains(RECORDS_STORE) || !database.objectStoreNames.contains(OUTBOX_STORE)) {
    database.close()
    throw new Error('Expected local expense stores were not found')
  }

  return new Promise<{ records: DiagnosticRecord[]; outbox: DiagnosticRecord[] }>((resolve, reject) => {
    const transaction = database.transaction([RECORDS_STORE, OUTBOX_STORE], 'readonly')
    const result = { records: [] as DiagnosticRecord[], outbox: [] as DiagnosticRecord[] }
    let finished = false

    const fail = () => {
      if (finished) return
      finished = true
      database.close()
      reject(new Error('Could not read local expense records'))
    }

    const scan = (storeName: string, destination: DiagnosticRecord[]) => {
      const request = transaction.objectStore(storeName).openCursor()
      request.onerror = fail
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const local = cursor.value as LocalRecord
        destination.push({
          id: local.id,
          date: local.expense.date,
          total: local.expense.total,
          deleted: local.deleted,
        })
        cursor.continue()
      }
    }

    transaction.oncomplete = () => {
      if (finished) return
      finished = true
      database.close()
      resolve(result)
    }
    transaction.onerror = fail
    transaction.onabort = fail
    scan(RECORDS_STORE, result.records)
    scan(OUTBOX_STORE, result.outbox)
  })
}

const fingerprintId = async (id: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const collectExpenseSyncDiagnostic = async (): Promise<ExpenseSyncDiagnostic> => {
  const localSnapshot = await readDiagnosticRecords()
  const localById = new Map(localSnapshot.records.map((record) => [record.id, record]))
  const pendingById = new Set(localSnapshot.outbox.map((record) => record.id))
  const localActive = localSnapshot.records.filter((record) => !record.deleted)
  const remoteRecords: DiagnosticRecord[] = []
  const errors: string[] = []
  let lastId: string | null = null
  let remoteReadComplete = false

  try {
    while (true) {
      let query = supabase
        .from(EXPENSES_TABLE)
        .select('id, date:record->>date, total:record->>total, deleted')
        .order('id', { ascending: true })
        .limit(REMOTE_PAGE_SIZE)
      if (lastId !== null) query = query.gt('id', lastId)

      const { data, error } = await query
      if (error) throw new Error('Supabase read failed')
      const page = data as unknown as Omit<DiagnosticRecord, 'updatedAt'>[]
      if (page.length === 0) {
        remoteReadComplete = true
        break
      }
      remoteRecords.push(...page.map((record) => ({
        id: record.id,
        date: record.date ?? '',
        total: record.total ?? '',
        deleted: record.deleted,
      })))
      const nextId = page[page.length - 1].id
      if (!nextId || (lastId !== null && nextId <= lastId)) {
        throw new Error('Supabase pagination did not advance')
      }
      lastId = nextId
    }
  } catch {
    errors.push('Could not complete the read-only Supabase query using this phone’s existing session.')
  }

  const remoteById = new Map(remoteRecords.map((record) => [record.id, record]))
  const remoteActive = remoteRecords.filter((record) => !record.deleted)
  const localOnly = remoteReadComplete
    ? localActive.filter((record) => !remoteById.has(record.id) || remoteById.get(record.id)?.deleted)
    : []
  const remoteOnly = remoteReadComplete
    ? remoteActive.filter((record) => !localById.has(record.id) || localById.get(record.id)?.deleted)
    : []
  const sameIdMismatch = remoteReadComplete
    ? localActive.filter((local) => {
      const remote = remoteById.get(local.id)
      return remote && !remote.deleted && (
        local.date !== remote.date
        || diagnosticAmountInCents(local.total) !== diagnosticAmountInCents(remote.total)
      )
    })
    : []

  return {
    capturedAt: new Date().toISOString(),
    localRecordCount: localSnapshot.records.length,
    localActiveCount: localActive.length,
    pendingSyncCount: localSnapshot.outbox.length,
    localActiveTotalCents: localActive.reduce((total, record) => total + diagnosticAmountInCents(record.total), 0),
    supabaseVisibleRecordCount: remoteReadComplete ? remoteRecords.length : null,
    supabaseVisibleActiveCount: remoteReadComplete ? remoteActive.length : null,
    supabaseVisibleActiveTotalCents: remoteReadComplete
      ? remoteActive.reduce((total, record) => total + diagnosticAmountInCents(record.total), 0)
      : null,
    missingRemotelyCount: remoteReadComplete ? localOnly.length : null,
    missingLocallyCount: remoteReadComplete ? remoteOnly.length : null,
    missingEitherSideCount: remoteReadComplete ? localOnly.length + remoteOnly.length : null,
    localOnly: remoteReadComplete
      ? await Promise.all(localOnly.map(async (record) => ({
        fingerprint: await fingerprintId(record.id),
        pending: pendingById.has(record.id),
      })))
      : null,
    remoteOnly: remoteReadComplete
      ? await Promise.all(remoteOnly.map(async (record) => ({
        fingerprint: await fingerprintId(record.id),
        pending: pendingById.has(record.id),
      })))
      : null,
    sameIdMismatch: remoteReadComplete
      ? await Promise.all(sameIdMismatch.map(async (record) => ({
        fingerprint: await fingerprintId(record.id),
        pending: pendingById.has(record.id),
      })))
      : null,
    errors,
  }
}

const openDatabase = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
  request.onupgradeneeded = () => {
    const database = request.result
    if (!database.objectStoreNames.contains(RECORDS_STORE)) {
      database.createObjectStore(RECORDS_STORE, { keyPath: 'id' })
    }
    if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
      database.createObjectStore(OUTBOX_STORE, { keyPath: 'id' })
    }
  }
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error ?? new Error('Could not open local expense storage'))
  request.onblocked = () => reject(new Error('Local expense storage is blocked by another tab'))
})

const readAll = <T,>(storeName: string) => openDatabase().then((database) => new Promise<T[]>((resolve, reject) => {
  const transaction = database.transaction(storeName, 'readonly')
  const request = transaction.objectStore(storeName).getAll()
  request.onsuccess = () => resolve(request.result as T[])
  request.onerror = () => reject(request.error ?? new Error('Could not read local expense storage'))
  transaction.oncomplete = () => database.close()
  transaction.onerror = () => {
    database.close()
    reject(transaction.error ?? new Error('Could not read local expense storage'))
  }
}))

const updateLocalStores = (
  update: (records: IDBObjectStore, outbox: IDBObjectStore) => void,
) => openDatabase().then((database) => new Promise<void>((resolve, reject) => {
  const transaction = database.transaction([RECORDS_STORE, OUTBOX_STORE], 'readwrite')
  update(transaction.objectStore(RECORDS_STORE), transaction.objectStore(OUTBOX_STORE))
  transaction.oncomplete = () => {
    database.close()
    resolve()
  }
  transaction.onerror = () => {
    database.close()
    reject(transaction.error ?? new Error('Could not save local expenses'))
  }
  transaction.onabort = () => {
    database.close()
    reject(transaction.error ?? new Error('Could not save local expenses'))
  }
}))

export const initializeLocalExpenses = async (legacyExpenses: ExpenseRecord[]) => {
  await updateLocalStores((records, outbox) => {
    const request = records.getAll()
    request.onsuccess = () => {
      const existing = new Set((request.result as LocalRecord[]).map((record) => record.id))
      const now = new Date().toISOString()
      legacyExpenses.forEach((expense) => {
        if (existing.has(expense.id)) return
        const receiptPath = expense.attachmentData ? getReceiptPath(expense.id) : null
        const localExpense = {
          ...expense,
          receiptPath,
          attachmentAvailable: Boolean(receiptPath),
        }
        const localRecord: LocalRecord = {
          id: expense.id,
          expense: localExpense,
          updatedAt: now,
          deleted: false,
          receiptPath,
          thumbnailPath: receiptPath ? getThumbnailPath(receiptPath) : null,
          receiptUploadPending: Boolean(receiptPath),
          thumbnailUploadPending: Boolean(localExpense.thumbnailData && receiptPath),
        }
        records.put(localRecord)
        outbox.put(localRecord)
      })
    }
  })
  return (await readAll<LocalRecord>(RECORDS_STORE))
    .filter((record) => !record.deleted)
    .map((record) => record.expense)
}

export const saveLocalExpenses = async (
  nextExpenses: ExpenseRecord[],
  previousExpenses: ExpenseRecord[],
  deletedExpenseIds: string[] = [],
) => {
  await updateLocalStores((records, outbox) => {
    const request = records.getAll()
    request.onsuccess = () => {
      const current = new Map((request.result as LocalRecord[]).map((record) => [record.id, record]))

      nextExpenses.forEach((expense) => {
        const saved = current.get(expense.id)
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
        if (saved && !saved.deleted && JSON.stringify(saved.expense) === JSON.stringify(localExpense)) return
        const updatedAt = nextTimestamp(saved?.updatedAt)
        const localRecord: LocalRecord = {
          id: expense.id,
          expense: localExpense,
          updatedAt,
          deleted: false,
          receiptPath,
          thumbnailPath,
          receiptUploadPending: receiptChanged || Boolean(saved?.receiptUploadPending),
          thumbnailUploadPending: (receiptChanged || Boolean(saved?.thumbnailUploadPending))
            && Boolean(expense.thumbnailData && expense.attachmentType.startsWith('image/')),
        }
        records.put(localRecord)
        outbox.put(localRecord)
      })

      const deletedIds = new Set(deletedExpenseIds)
      previousExpenses.forEach((expense) => {
        if (!deletedIds.has(expense.id)) return
        const saved = current.get(expense.id)
        const localRecord: LocalRecord = {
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
      })
    }
  })
}

const dataUrlToBlob = (dataUrl: string) => {
  const separator = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || separator < 0) {
    throw new Error('The saved receipt data is invalid')
  }
  const metadata = dataUrl.slice(0, separator)
  const content = dataUrl.slice(separator + 1)
  const mimeType = metadata.slice(5).split(';')[0] || 'application/octet-stream'
  const binary = metadata.endsWith(';base64')
    ? atob(content)
    : decodeURIComponent(content)
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
  return new Blob([bytes], { type: mimeType })
}

const getRemoteExpenses = async () => {
  const expenses: RemoteRecord[] = []
  const seenIds = new Set<string>()
  let lastId: string | null = null
  let expectedTotalCount: number | null = null

  while (true) {
    let query = supabase
      .from(EXPENSES_TABLE)
      .select(
        'id, record, receipt_path, deleted, updated_at',
        lastId === null ? { count: 'exact' } : undefined,
      )
      .order('id', { ascending: true })
      .limit(REMOTE_PAGE_SIZE)
    if (lastId) query = query.gt('id', lastId)

    const { data, error, count } = await query
    if (error) throw error
    if (!Array.isArray(data)) {
      throw new Error('Supabase returned an incomplete expense snapshot')
    }
    if (expectedTotalCount === null) {
      if (count === null || !Number.isSafeInteger(count) || count < 0) {
        throw new Error('Supabase returned an incomplete expense snapshot')
      }
      expectedTotalCount = count
    } else if (count !== null) {
      throw new Error('Supabase returned an unexpected count for a later page')
    }

    const page = data as unknown as RemoteRecord[]
    for (const record of page) {
      if (
        typeof record.id !== 'string'
        || !record.id
        || (lastId !== null && record.id <= lastId)
        || seenIds.has(record.id)
      ) {
        throw new Error('Supabase expense pagination did not advance consistently')
      }
      seenIds.add(record.id)
    }
    expenses.push(...page)
    if (expenses.length === expectedTotalCount) return expenses
    if (expenses.length > expectedTotalCount || page.length === 0) {
      throw new Error('Supabase returned an incomplete expense snapshot')
    }

    const nextId = page[page.length - 1].id
    if (!nextId || (lastId !== null && nextId <= lastId)) {
      throw new Error('Supabase expense pagination did not advance')
    }
    lastId = nextId
  }
}

const getLocalReceiptPath = (local: LocalRecord) =>
  local.receiptPath
  ?? local.expense.receiptPath
  ?? (local.expense.attachmentData ? getReceiptPath(local.id) : null)

const normalizeLocalRecord = (local: LocalRecord, remote?: RemoteRecord): LocalRecord => {
  const localReceiptPath = getLocalReceiptPath(local)
  const isReplacement = localReceiptPath?.includes('/receipts/') ?? false
  const receiptPath = isReplacement
    ? localReceiptPath
    : remote?.receipt_path ?? localReceiptPath ?? (local.expense.attachmentData ? getReceiptPath(local.id) : null)
  const remoteHasThisReceipt = Boolean(remote?.receipt_path && remote.receipt_path === receiptPath)
  return {
    ...local,
    expense: {
      ...local.expense,
      receiptPath,
      attachmentAvailable: Boolean(receiptPath || local.expense.attachmentData),
    },
    receiptPath,
    thumbnailPath: localReceiptPath === receiptPath && local.thumbnailPath
      ? local.thumbnailPath
      : receiptPath ? getThumbnailPath(receiptPath) : null,
    receiptUploadPending: remoteHasThisReceipt
      ? false
      : local.receiptUploadPending ?? Boolean(local.expense.attachmentData),
    thumbnailUploadPending: local.thumbnailUploadPending
      ?? Boolean(!remote && local.expense.thumbnailData && local.expense.attachmentType.startsWith('image/')),
  }
}

const storeRemoteRecord = async (remote: RemoteRecord, existing?: LocalRecord) => {
  const localReceiptPath = existing ? getLocalReceiptPath(existing) : null
  const receiptPath = remote.receipt_path ?? localReceiptPath
  const sameReceipt = localReceiptPath === receiptPath
  const expense: ExpenseRecord = {
    ...(existing?.expense ?? {}),
    ...remote.record,
    id: remote.id,
    attachmentData: sameReceipt ? existing?.expense.attachmentData ?? '' : '',
    thumbnailData: sameReceipt ? existing?.expense.thumbnailData : undefined,
    receiptPath,
    attachmentAvailable: Boolean(receiptPath),
  }
  await updateLocalStores((records, outbox) => {
    const localRequest = records.get(remote.id)
    const outboxRequest = outbox.get(remote.id)
    const saveIfCurrent = () => {
      if (localRequest.readyState !== 'done' || outboxRequest.readyState !== 'done') return
      const current = localRequest.result as LocalRecord | undefined
      const pending = outboxRequest.result as LocalRecord | undefined
      if (
        (pending && pending.updatedAt >= remote.updated_at)
        || (current && current.updatedAt >= remote.updated_at)
      ) return
      records.put({
        id: remote.id,
        expense,
        updatedAt: remote.updated_at,
        deleted: remote.deleted,
        receiptPath,
        thumbnailPath: receiptPath ? getThumbnailPath(receiptPath) : null,
        receiptUploadPending: false,
        thumbnailUploadPending: false,
      } satisfies LocalRecord)
      outbox.delete(remote.id)
    }
    localRequest.onsuccess = saveIfCurrent
    outboxRequest.onsuccess = saveIfCurrent
  })
}

const removeOutboxIfUnchanged = async (sent: LocalRecord) => {
  await updateLocalStores((records, outbox) => {
    const request = outbox.get(sent.id)
    request.onsuccess = () => {
      const current = request.result as LocalRecord | undefined
      const comparableExpense = (expense: ExpenseRecord) => {
        const { receiptPath: _receiptPath, attachmentAvailable: _attachmentAvailable, ...data } = expense
        void _receiptPath
        void _attachmentAvailable
        return JSON.stringify(data)
      }
      if (
        current?.updatedAt === sent.updatedAt
        && current.deleted === sent.deleted
        && comparableExpense(current.expense) === comparableExpense(sent.expense)
      ) {
        outbox.delete(sent.id)
        records.put({
          ...current,
          expense: {
            ...current.expense,
            attachmentData: sent.receiptPath ? '' : current.expense.attachmentData,
            receiptPath: sent.receiptPath,
            attachmentAvailable: Boolean(sent.receiptPath || current.expense.attachmentData),
          },
          receiptPath: sent.receiptPath,
          thumbnailPath: sent.thumbnailPath,
          receiptUploadPending: false,
          thumbnailUploadPending: false,
        })
      }
    }
  })
}

const uploadPendingRecord = async (local: LocalRecord) => {
  const receiptPath = local.deleted ? null : local.receiptPath
  const {
    attachmentData,
    thumbnailData,
    ...recordWithLocalFields
  } = local.expense
  const { attachmentAvailable, receiptPath: _recordReceiptPath, ...record } = recordWithLocalFields
  void attachmentAvailable
  void _recordReceiptPath
  if (!local.deleted && attachmentData && local.receiptUploadPending && receiptPath) {
    const receipt = dataUrlToBlob(attachmentData)
    const { error: uploadError } = await supabase.storage
      .from(RECEIPTS_BUCKET)
      .upload(receiptPath, receipt, {
        upsert: false,
        contentType: receipt.type,
      })
    if (uploadError) {
      const alreadyExists = typeof uploadError === 'object'
        && uploadError !== null
        && (('status' in uploadError && uploadError.status === 409)
          || ('statusCode' in uploadError && uploadError.statusCode === '409')
          || ('code' in uploadError && uploadError.code === 'ResourceAlreadyExists'))
      if (!alreadyExists) throw uploadError
    }
  }
  if (!local.deleted && thumbnailData && local.thumbnailUploadPending && local.thumbnailPath) {
    await uploadReceiptThumbnailObject(local.thumbnailPath, dataUrlToBlob(thumbnailData))
  }

  const { error } = await supabase.from(EXPENSES_TABLE).upsert({
    id: local.id,
    record,
    receipt_path: receiptPath,
    deleted: local.deleted,
    updated_at: local.updatedAt,
  }, { onConflict: 'id' })
  if (error) throw error
  await removeOutboxIfUnchanged(local)
}

export const synchronizeExpenses = async (
  localInitialization: Promise<ExpenseRecord[]>,
  onConfirmedSnapshot?: (result: { localExpenses?: ExpenseRecord[]; confirmedExpenses: ExpenseRecord[] }) => void,
) => {
  await ensureAnonymousSession()
  const remoteRecords = await getRemoteExpenses()
  const toConfirmedExpenses = (records: RemoteRecord[], localById?: Map<string, LocalRecord>) =>
    records
      .filter((record) => !record.deleted)
      .map((record) => {
        const local = localById?.get(record.id)
        const localReceiptPath = local ? getLocalReceiptPath(local) : null
        const receiptPath = record.receipt_path ?? localReceiptPath
        const sameReceipt = localReceiptPath === receiptPath
        return {
          ...(local?.expense ?? {}),
          ...record.record,
          id: record.id,
          attachmentData: sameReceipt ? local?.expense.attachmentData ?? '' : '',
          thumbnailData: sameReceipt ? local?.expense.thumbnailData : undefined,
          receiptPath,
          attachmentAvailable: Boolean(receiptPath),
        }
      })

  const publishSnapshot = (result: { localExpenses?: ExpenseRecord[]; confirmedExpenses: ExpenseRecord[] }) => {
    if (onConfirmedSnapshot) onConfirmedSnapshot(result)
  }
  publishSnapshot({ confirmedExpenses: toConfirmedExpenses(remoteRecords) })

  await localInitialization
  const remoteById = new Map(remoteRecords.map((record) => [record.id, record]))
  const localRecords = (await readAll<LocalRecord>(RECORDS_STORE))
    .map((record) => normalizeLocalRecord(record, remoteById.get(record.id)))
  const pendingRecords = (await readAll<LocalRecord>(OUTBOX_STORE))
    .map((record) => normalizeLocalRecord(record, remoteById.get(record.id)))
  const localById = new Map(localRecords.map((record) => [record.id, record]))
  const pendingById = new Map(pendingRecords.map((record) => [record.id, record]))
  publishSnapshot({
    localExpenses: localRecords
      .filter((record) => !record.deleted)
      .map((record) => record.expense),
    confirmedExpenses: toConfirmedExpenses(remoteRecords, localById),
  })

  for (let index = 0; index < remoteRecords.length; index += 4) {
    await Promise.all(remoteRecords.slice(index, index + 4).map(async (remote) => {
      if (pendingById.has(remote.id)) return
      const local = localById.get(remote.id)
      if (local && local.updatedAt > remote.updated_at) {
        await updateLocalStores((_records, outbox) => outbox.put(local))
        pendingById.set(local.id, local)
        return
      }
      await storeRemoteRecord(remote, local)
    }))
  }

  for (const local of localRecords) {
    if (remoteById.has(local.id) || local.deleted || pendingById.has(local.id)) continue
    await updateLocalStores((_records, outbox) => outbox.put(local))
    pendingById.set(local.id, local)
  }

  const queuedRecords = (await readAll<LocalRecord>(OUTBOX_STORE))
    .map((record) => normalizeLocalRecord(record, remoteById.get(record.id)))
  for (let index = 0; index < queuedRecords.length; index += 4) {
    await Promise.all(queuedRecords.slice(index, index + 4).map(uploadPendingRecord))
  }

  const latestRemoteRecords = queuedRecords.length > 0
    ? await getRemoteExpenses()
    : remoteRecords
  const latestLocalRecords = await readAll<LocalRecord>(RECORDS_STORE)
  const remainingOutbox = await readAll<LocalRecord>(OUTBOX_STORE)
  const latestLocalById = new Map(latestLocalRecords.map((record) => [record.id, record]))
  const remainingOutboxIds = new Set(remainingOutbox.map((record) => record.id))
  for (let index = 0; index < latestRemoteRecords.length; index += 4) {
    await Promise.all(latestRemoteRecords.slice(index, index + 4).map(async (remote) => {
      const local = latestLocalById.get(remote.id)
      if (remainingOutboxIds.has(remote.id) || (local && local.updatedAt > remote.updated_at)) return
      await storeRemoteRecord(remote, local)
    }))
  }

  const latestRemoteById = new Map(latestRemoteRecords.map((record) => [record.id, record]))
  const finalLocalRecords = (await readAll<LocalRecord>(RECORDS_STORE))
    .map((record) => normalizeLocalRecord(record, latestRemoteById.get(record.id)))
  const finalLocalById = new Map(finalLocalRecords.map((record) => [record.id, record]))
  const confirmedExpenses = toConfirmedExpenses(latestRemoteRecords, finalLocalById)

  const result = {
    localExpenses: finalLocalRecords
      .filter((record) => !record.deleted)
      .map((record) => ({
        ...record.expense,
        receiptPath: record.receiptPath,
        attachmentAvailable: Boolean(record.receiptPath || record.expense.attachmentData),
      })),
    confirmedExpenses,
  }
  publishSnapshot(result)
  return result
}
