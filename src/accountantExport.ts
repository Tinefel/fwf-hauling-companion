import { getReceiptPath } from './receiptMediaPaths.ts'

type ExportReceiptExpense = {
  id: string
  receiptPath?: string | null
  attachmentData?: string
  attachmentAvailable?: boolean
  attachmentName?: string
  attachmentType?: string
}

export const getQuarterDateRange = (quarter: string, year: string) => {
  const quarterMatch = /^Q([1-4])$/.exec(quarter)
  const yearNumber = Number(year)
  if (!quarterMatch || !Number.isInteger(yearNumber) || yearNumber < 1 || yearNumber > 9998) {
    throw new Error('The selected quarter or year is invalid.')
  }
  const startMonth = (Number(quarterMatch[1]) - 1) * 3 + 1
  const endMonth = startMonth + 3
  const start = `${yearNumber}-${String(startMonth).padStart(2, '0')}-01`
  const end = endMonth > 12
    ? `${yearNumber + 1}-01-01`
    : `${yearNumber}-${String(endMonth).padStart(2, '0')}-01`
  return { start, end }
}

export const getExpensesForQuarter = <T extends { date: string }>(
  expenses: T[],
  quarter: string,
  year: string,
  isValidDate: (date: string) => boolean,
) => {
  const { start, end } = getQuarterDateRange(quarter, year)
  return expenses.filter((expense) => (
    isValidDate(expense.date) && expense.date >= start && expense.date < end
  ))
}

export const mapWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  mapItem: (item: T, index: number) => Promise<R>,
) => {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error('The receipt export concurrency limit must be a positive integer.')
  }
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await mapItem(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

export const getReceiptPathsForExport = (expense: ExportReceiptExpense) => {
  if (expense.receiptPath) return [expense.receiptPath]
  const hasLegacyReceiptReference = Boolean(
    expense.attachmentData
    || expense.attachmentAvailable
    || expense.attachmentName
    || expense.attachmentType,
  )
  return hasLegacyReceiptReference ? [getReceiptPath(expense.id)] : []
}

const receiptFilenamePart = (value: string) => value
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-zA-Z0-9._-]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 60) || 'Unknown'

const receiptExtension = (name: string, mimeType: string) => {
  const originalExtension = /\.([a-z0-9]{1,10})$/i.exec(name)?.[1]
  if (originalExtension) return originalExtension
  const extensions: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'application/pdf': 'pdf',
  }
  return extensions[mimeType] || 'bin'
}

export const getUniqueReceiptFilename = (
  date: string,
  merchant: string,
  originalName: string,
  mimeType: string,
  usedFilenames: Set<string>,
) => {
  const extension = receiptExtension(originalName, mimeType)
  const baseName = `${receiptFilenamePart(date)}_${receiptFilenamePart(merchant || 'Unknown_Merchant')}`
  let duplicateNumber = 1
  let filename = `${baseName}.${extension}`
  while (usedFilenames.has(filename.toLowerCase())) {
    duplicateNumber += 1
    filename = `${baseName}_${duplicateNumber}.${extension}`
  }
  usedFilenames.add(filename.toLowerCase())
  return filename
}

const startsWithBytes = (bytes: Uint8Array, signature: number[]) =>
  signature.every((byte, index) => bytes[index] === byte)

export const validateOriginalReceipt = async (blob: Blob, mimeType: string, filename: string) => {
  if (blob.size === 0) throw new Error('The original receipt file is empty.')
  const extension = /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toLowerCase() ?? ''
  const type = mimeType.toLowerCase()
  const bytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer())
  const expectedType = type === 'application/octet-stream'
    ? ({
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      heic: 'image/heic',
      heif: 'image/heif',
      avif: 'image/avif',
      pdf: 'application/pdf',
      bmp: 'image/bmp',
      tif: 'image/tiff',
      tiff: 'image/tiff',
      svg: 'image/svg+xml',
    }[extension] ?? type)
    : type

  if (expectedType === 'image/jpeg' && !startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    throw new Error('The original JPEG receipt has an invalid file signature.')
  }
  if (expectedType === 'image/png' && !startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    throw new Error('The original PNG receipt has an invalid file signature.')
  }
  if (expectedType === 'application/pdf' && new TextDecoder().decode(bytes.slice(0, 5)) !== '%PDF-') {
    throw new Error('The original PDF receipt has an invalid file signature.')
  }
  if (expectedType === 'image/webp' && (
    new TextDecoder().decode(bytes.slice(0, 4)) !== 'RIFF'
    || new TextDecoder().decode(bytes.slice(8, 12)) !== 'WEBP'
  )) {
    throw new Error('The original WebP receipt has an invalid file signature.')
  }
  if (expectedType === 'image/gif' && !/^GIF8[79]a$/.test(new TextDecoder().decode(bytes.slice(0, 6)))) {
    throw new Error('The original GIF receipt has an invalid file signature.')
  }
  if (expectedType === 'image/bmp' && new TextDecoder().decode(bytes.slice(0, 2)) !== 'BM') {
    throw new Error('The original BMP receipt has an invalid file signature.')
  }
  if (expectedType === 'image/tiff' && !(
    startsWithBytes(bytes, [0x49, 0x49, 0x2a, 0x00])
    || startsWithBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a])
  )) {
    throw new Error('The original TIFF receipt has an invalid file signature.')
  }
  if (expectedType === 'image/svg+xml') {
    const header = new TextDecoder().decode(await blob.slice(0, 512).arrayBuffer()).replace(/^\uFEFF/, '').trimStart()
    if (!/<svg(?:\s|>)/i.test(header)) throw new Error('The original SVG receipt has an invalid file signature.')
  }
  if (['image/heic', 'image/heif', 'image/avif'].includes(expectedType)) {
    const brand = new TextDecoder().decode(bytes.slice(8, 12))
    if (new TextDecoder().decode(bytes.slice(4, 8)) !== 'ftyp' || !/^(hei[cfmx]|mif1|msf1|avif|avis)$/.test(brand)) {
      throw new Error('The original HEIF receipt has an invalid file signature.')
    }
  }
  if (expectedType.startsWith('image/') && ![
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/bmp',
    'image/tiff',
    'image/svg+xml',
    'image/heic',
    'image/heif',
    'image/avif',
  ].includes(expectedType)) {
    if (typeof createImageBitmap !== 'function') {
      throw new Error(`Could not validate the ${expectedType} original receipt in this browser.`)
    }
    let bitmap: ImageBitmap
    try {
      bitmap = await createImageBitmap(blob)
    } catch (error) {
      throw new Error(`The original ${expectedType} receipt could not be decoded.`, { cause: error })
    }
    bitmap.close()
  }
}

type ExportIntegrityInput = {
  expenseCount: number
  expenseRowCount: number
  referencedExpenseIds: string[]
  packagedExpenseIds: string[]
  expectedReceiptLinks: Array<{ expenseId: string; target: string }>
  actualReceiptLinks: Array<{ expenseId: string; target: string }>
  archiveEntryNames: string[]
  worksheetNames: string[]
}

const REQUIRED_WORKSHEETS = ['Individual Expenses', 'Category Summary', 'Quarterly Tax Summary']

export const assertAccountantExportIntegrity = ({
  expenseCount,
  expenseRowCount,
  referencedExpenseIds,
  packagedExpenseIds,
  expectedReceiptLinks,
  actualReceiptLinks,
  archiveEntryNames,
  worksheetNames,
}: ExportIntegrityInput) => {
  if (expenseRowCount !== expenseCount) {
    throw new Error('The workbook does not contain every expense in the selected quarter.')
  }
  if (packagedExpenseIds.length !== referencedExpenseIds.length
    || new Set(packagedExpenseIds).size !== packagedExpenseIds.length
    || referencedExpenseIds.some((id) => !packagedExpenseIds.includes(id))) {
    throw new Error('The ZIP does not contain exactly one original for every referenced receipt.')
  }
  if (worksheetNames.length !== REQUIRED_WORKSHEETS.length
    || REQUIRED_WORKSHEETS.some((name) => !worksheetNames.includes(name))) {
    throw new Error('The workbook is missing one or more required worksheets.')
  }
  const archiveEntries = new Set(archiveEntryNames)
  if (!archiveEntries.has('Expense_Report.xlsx')
    || expectedReceiptLinks.length !== referencedExpenseIds.length
    || actualReceiptLinks.length !== expectedReceiptLinks.length
    || new Set(expectedReceiptLinks.map(({ target }) => target.toLowerCase())).size !== expectedReceiptLinks.length
    || expectedReceiptLinks.some(({ target }) => !archiveEntries.has(target))
    || actualReceiptLinks.some(({ expenseId, target }, index) => {
      const expected = expectedReceiptLinks[index]
      return !expected || expected.expenseId !== expenseId || expected.target !== target
    })) {
    throw new Error('A workbook receipt hyperlink does not point to a unique file in the ZIP.')
  }
}
