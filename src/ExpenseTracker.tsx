import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { CameraIcon, CheckCircleIcon, DocumentArrowUpIcon, DocumentTextIcon, PencilSquareIcon, PhotoIcon, TruckIcon } from '@heroicons/react/24/outline'
import JSZip from 'jszip'
import * as XLSX from 'xlsx'
import type { ExtractedReceipt, ReceiptApiResponse, ReceiptTimings } from './receiptTypes'
import { amountInCents, calculateMissingSubtotal, isValidRequiredAmount } from './expenseAmounts'
import {
  createReceiptThumbnailDataUrl,
  createReceiptThumbnailDataUrlFromBlob,
  loadFullSizeReceipt,
} from './receiptThumbnailCache'
import { getReceiptPath } from './receiptMediaPaths'
import { withTimeout } from './asyncTimeout'
import {
  assertAccountantExportIntegrity,
  getExpensesForQuarter,
  getReceiptPathsForExport,
  getUniqueReceiptFilename,
  mapWithConcurrency,
  validateOriginalReceipt,
} from './accountantExport'

export type ExpenseRecord = {
  id: string
  merchant: string
  date: string
  category: string
  subtotal: string
  gst: string
  pst: string
  total: string
  invoiceNumber: string
  description: string
  paymentMethod: string
  currency: string
  lineItems: string
  attachmentName: string
  attachmentType: string
  attachmentData: string
  createdAt: string
  thumbnailData?: string
  receiptPath?: string | null
  attachmentAvailable?: boolean
}

type ExpenseTrackerProps = {
  expenses: ExpenseRecord[]
  onExpensesChange: (expenses: ExpenseRecord[], deletedExpenseId?: string) => Promise<void>
}

type ExpenseDraft = Omit<ExpenseRecord, 'id' | 'createdAt'>
type ExpenseDraftField = Exclude<keyof ExpenseDraft, 'thumbnailData' | 'receiptPath' | 'attachmentAvailable'>

const CATEGORIES = ['Fuel / Gas', 'Maintenance & Repairs', 'Parts', 'Vehicle / Truck', 'Insurance / Licensing & Registration', 'Meals', 'Advertising / Marketing', 'Miscellaneous']
const canonicalCategory = (value: string | null) => {
  switch (value) {
    case 'Insurance':
    case 'Registration / Licensing':
      return 'Insurance / Licensing & Registration'
    case 'Tires':
    case 'Supplies':
    case 'Equipment':
      return 'Parts'
    case 'Trailer':
      return 'Maintenance & Repairs'
    case 'Office':
    case 'Phone / Communications':
    case 'Tolls':
    case 'Professional Services':
      return 'Miscellaneous'
    default:
      return CATEGORIES.includes(value ?? '') ? value! : 'Miscellaneous'
  }
}
const emptyDraft: ExpenseDraft = {
  merchant: '', date: '', category: 'Other', subtotal: '', gst: '', pst: '', total: '', invoiceNumber: '', description: '', paymentMethod: '', currency: 'CAD', lineItems: '', attachmentName: '', attachmentType: '', attachmentData: '',
}
const CLIENT_TIMEOUT_MS = 20_000
const MAX_IMAGE_EDGE_PX = 1600
const JPEG_QUALITY = 0.8
const ACCOUNTANT_EXPORT_RECEIPT_CONCURRENCY = 3

const readDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not attach receipt'))
  reader.onerror = () => reject(reader.error ?? new Error('Could not attach receipt'))
  reader.readAsDataURL(file)
})
// Resize only the OCR upload; the original receipt is retained for the expense attachment.
const compressReceiptImage = async (file: File): Promise<File> => {
  if (!file.type.startsWith('image/')) return file
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch (error) {
    throw new Error('Could not process this receipt image on this device. Choose a JPEG or PNG image, or upload a PDF.', { cause: error })
  }
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE_PX / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.round(bitmap.width * scale)
    canvas.height = Math.round(bitmap.height * scale)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not prepare the receipt image on this device.')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY))
    if (!blob) throw new Error('Could not create a smaller receipt image on this device.')
    return new File([blob], `${file.name.replace(/\.[^.]+$/, '')}.jpg`, { type: 'image/jpeg' })
  } catch (error) {
    throw new Error('Could not prepare this receipt image. Choose a JPEG or PNG image, or upload a PDF.', { cause: error })
  } finally {
    bitmap.close()
    canvas.width = 0
    canvas.height = 0
  }
}
type ScanStage = 'compressing' | 'uploading' | 'reading' | 'done'
type ScanProgress = { stage: ScanStage; uploadFraction: number }
type ScanState = ScanProgress & { fileName: string; isPdf: boolean; previewUrl: string | null }
const STAGE_LABELS: Record<ScanStage, string> = { compressing: 'Compressing…', uploading: 'Uploading…', reading: 'Reading receipt…', done: 'Done' }
// How long "Done" shows before the review form opens: the truck animation (~1800ms), or 400ms with reduced motion.
const DONE_ANIMATION_MS = 1800
const DONE_REDUCED_MOTION_MS = 400

// XMLHttpRequest instead of fetch because only XHR reports upload progress.
const postReceipt = (body: string, onUploadProgress: (fraction: number) => void, timeoutMessage: string) =>
  new Promise<{ status: number; body: ReceiptApiResponse | null }>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/receipt')
    xhr.setRequestHeader('content-type', 'application/json')
    xhr.timeout = CLIENT_TIMEOUT_MS
    xhr.upload.onprogress = (event) => { if (event.lengthComputable && event.total > 0) onUploadProgress(Math.min(1, event.loaded / event.total)) }
    xhr.upload.onload = () => onUploadProgress(1)
    xhr.onload = () => {
      let parsed: ReceiptApiResponse | null
      try {
        const json: unknown = JSON.parse(xhr.responseText)
        parsed = typeof json === 'object' && json !== null ? json as ReceiptApiResponse : null
      } catch {
        parsed = null // non-JSON body (e.g. Vercel's 413 page) → fallbackErrorFor(status)
      }
      resolve({ status: xhr.status, body: parsed })
    }
    xhr.ontimeout = () => reject(new Error(timeoutMessage))
    xhr.onerror = () => reject(new Error('Could not reach the server. Check your connection and try again.'))
    xhr.send(body)
  })

// Diagnostics: one [receipt-timing] console line per scan. Upload ≈ round trip − server total.
type ClientTimings = { compressMs: number | null; encodeMs: number | null; roundTripMs: number | null }
const formatTimingLine = (original: File, uploaded: File | null, outcome: string, client: ClientTimings, server: ReceiptTimings | undefined) => {
  const ms = (value: number | null) => value == null ? '—' : `${Math.round(value)} ms`
  const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(2)} MB`
  const sizes = uploaded && uploaded !== original ? `${mb(original.size)} ${original.type || 'unknown'} → ${mb(uploaded.size)} ${uploaded.type}` : `${mb(original.size)} ${original.type || 'unknown'}`
  const parts = [`[receipt-timing] ${outcome}`, `file ${sizes}`, `compress ${ms(client.compressMs)}`, `encode ${ms(client.encodeMs)}`, `round trip ${ms(client.roundTripMs)}`]
  if (!server) return [...parts, 'server timings unavailable'].join(' | ')
  parts.push(`≈upload ${ms(client.roundTripMs == null ? null : client.roundTripMs - server.serverTotalMs)}`, `server ${ms(server.serverTotalMs)}`, `body ${mb(server.bodyBytes)}`, `body read ${ms(server.bodyReadMs)}`)
  if (server.claude) {
    const call = server.claude
    parts.push(`${call.model} ${ms(call.ms)} ${call.outcome}${call.httpStatus == null ? '' : ` HTTP ${call.httpStatus}`}${call.stopReason ? ` stop=${call.stopReason}` : ''}`)
    if (call.inputTokens != null || call.outputTokens != null) parts.push(`tokens in ${call.inputTokens ?? '—'} / out ${call.outputTokens ?? '—'}`)
  }
  if (server.parseMs != null) parts.push(`parse ${ms(server.parseMs)}`)
  return parts.join(' | ')
}
const fallbackErrorFor = (status: number) => status === 413
  ? 'This file is too large to upload (the limit is about 4.5 MB). Try a smaller photo or PDF.'
  : `Receipt scanning failed (HTTP ${status}). Please try again.`
const scanReceipt = async (
  file: File,
  onProgress: (progress: ScanProgress) => void,
  onPreparedFile: (file: File) => void,
): Promise<{ receipt: ExtractedReceipt; thumbnailData?: string; attachmentName: string; attachmentType: string }> => {
  let outcome = 'failed'
  let uploaded: File | null = null
  const client: ClientTimings = { compressMs: null, encodeMs: null, roundTripMs: null }
  let requestStartedAt: number | null = null
  let serverTimings: ReceiptTimings | undefined
  try {
    onProgress({ stage: 'compressing', uploadFraction: 0 })
    const compressStartedAt = performance.now()
    uploaded = await withTimeout(compressReceiptImage(file), CLIENT_TIMEOUT_MS, 'Preparing the receipt image timed out.')
    client.compressMs = performance.now() - compressStartedAt
    onPreparedFile(uploaded)
    const encodeStartedAt = performance.now()
    let preparedDataUrl = await withTimeout(readDataUrl(uploaded), CLIENT_TIMEOUT_MS, 'Preparing the receipt image timed out.')
    const separator = preparedDataUrl.indexOf(',')
    if (separator < 0) throw new Error('Could not prepare the receipt for upload.')
    const mimeType = uploaded.type || 'application/octet-stream'
    let payload = JSON.stringify({ mimeType, data: preparedDataUrl.slice(separator + 1) })
    client.encodeMs = performance.now() - encodeStartedAt
    const timeoutMessage = `Receipt scan timed out after ${CLIENT_TIMEOUT_MS / 1000} seconds with no response from the server. Check your connection and try again.`
    onProgress({ stage: 'uploading', uploadFraction: 0 })
    requestStartedAt = performance.now()
    const response = await postReceipt(
      payload,
      (fraction) => onProgress(fraction >= 1 ? { stage: 'reading', uploadFraction: 1 } : { stage: 'uploading', uploadFraction: fraction }),
      timeoutMessage,
    )
    client.roundTripMs = performance.now() - requestStartedAt
    preparedDataUrl = ''
    payload = ''
    const { body } = response
    serverTimings = body?.timings
    const isOk = response.status >= 200 && response.status < 300
    if (!isOk || !body || 'error' in body) throw new Error(body && 'error' in body ? body.error : fallbackErrorFor(response.status))
    const thumbnailData = file.type.startsWith('image/')
      ? await createReceiptThumbnailDataUrlFromBlob(file)
      : undefined
    outcome = 'ok'
    return {
      receipt: body,
      thumbnailData,
      attachmentName: file.name,
      attachmentType: file.type || mimeType,
    }
  } finally {
    if (client.roundTripMs == null && requestStartedAt != null) client.roundTripMs = performance.now() - requestStartedAt
    console.log(formatTimingLine(file, uploaded, outcome, client, serverTimings))
  }
}

function ScanProgressBar({ value, celebrate = false }: { value: number | null; celebrate?: boolean }) {
  const percent = value == null ? undefined : Math.round(value * 100)
  return (
    <div className="relative">
      <div role="progressbar" aria-label="Scan progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 w-full overflow-hidden rounded-full bg-stone-200">
        {value == null
          ? <div className="h-full w-1/3 rounded-full bg-amber-800 motion-safe:animate-receipt-indeterminate motion-reduce:w-full motion-reduce:opacity-60" />
          : celebrate
            // The truck pulls the fill to 100%; reduced motion just shows it full.
            ? <div className="h-full w-full rounded-full bg-amber-800 motion-safe:animate-receipt-truck-fill" />
            : <div className="h-full rounded-full bg-amber-800 transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${percent ?? 0}%` }} />}
      </div>
      {celebrate && (
        // Taller than the track and clipped at its edges, so the truck drives along it and exits off the right.
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-5 overflow-hidden motion-reduce:hidden">
          <div className="absolute bottom-0.5 motion-safe:animate-receipt-truck-drive">
            <span className="absolute -left-1 bottom-0.5 h-1.5 w-1.5 rounded-full bg-stone-400/70 motion-safe:animate-receipt-dust" />
            <span className="absolute -left-2.5 bottom-1 h-1 w-1 rounded-full bg-stone-400/60 motion-safe:animate-receipt-dust" style={{ animationDelay: '280ms' }} />
            <span className="absolute -left-1.5 bottom-0 h-1 w-1 rounded-full bg-stone-400/50 motion-safe:animate-receipt-dust" style={{ animationDelay: '560ms' }} />
            <TruckIcon className="h-4 w-4 text-amber-800" />
          </div>
        </div>
      )}
    </div>
  )
}

function ScanStatus({ scan }: { scan: ScanState }) {
  const [previewFailed, setPreviewFailed] = useState(false)
  const isDone = scan.stage === 'done'
  const progress = scan.stage === 'reading' ? null : scan.stage === 'uploading' ? scan.uploadFraction : isDone ? 1 : 0
  const FallbackIcon = scan.isPdf ? DocumentTextIcon : PhotoIcon
  return (
    <div className="mt-4 flex items-center gap-4 rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200">
      <div className="relative h-24 w-20 shrink-0 overflow-hidden rounded-xl bg-white ring-1 ring-stone-200">
        {scan.previewUrl && !previewFailed
          ? <img src={scan.previewUrl} alt="" className="h-full w-full object-cover" onError={() => setPreviewFailed(true)} />
          : <div className="flex h-full w-full items-center justify-center text-amber-900"><FallbackIcon className="h-9 w-9" /></div>}
        {!isDone && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-amber-900/10">
            <div className="absolute inset-x-0 top-0 h-0.5 bg-amber-600 shadow-[0_0_8px_2px_rgba(217,119,6,0.55)] motion-safe:animate-receipt-scan motion-reduce:hidden" />
          </div>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-stone-900">{scan.fileName}</p>
        <p aria-live="polite" className={`mt-1 flex items-center gap-1.5 text-sm ${isDone ? 'font-semibold text-emerald-700' : 'text-stone-600'}`}>
          {isDone && <CheckCircleIcon className="h-4 w-4 motion-safe:animate-receipt-check-pop" />}{STAGE_LABELS[scan.stage]}
        </p>
        <div className="mt-3"><ScanProgressBar value={progress} celebrate={isDone} /></div>
      </div>
    </div>
  )
}
const normalizeCategory = (value: string | null) => canonicalCategory(value)
const normalizeDate = (value: string | null) => {
  if (!value) return ''
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10)
}
const receiptToDraft = (receipt: ExtractedReceipt): Partial<ExpenseDraft> => ({
  merchant: receipt.vendor ?? '', date: normalizeDate(receipt.date), category: receipt.category ? normalizeCategory(receipt.category) : '',
  subtotal: receipt.subtotal == null ? '' : receipt.subtotal.toFixed(2), gst: receipt.gst == null ? '' : receipt.gst.toFixed(2),
  pst: receipt.pst == null ? '' : receipt.pst.toFixed(2), total: receipt.total == null ? '' : receipt.total.toFixed(2),
  invoiceNumber: receipt.receiptNumber ?? '', paymentMethod: receipt.paymentMethod ?? '',
})
const formatAmount = (value: string) => value && Number.isFinite(Number(value)) ? new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(Number(value)) : '—'
const formatCents = (value: number) => formatAmount((value / 100).toFixed(2))
const exportAmount = (value: string) => value.trim() && Number.isFinite(Number(value)) ? amountInCents(value) / 100 : ''
const formatCurrencyColumns = (sheet: XLSX.WorkSheet, columns: number[], rows: number) => {
  columns.forEach((column) => {
    for (let row = 1; row <= rows; row += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r: row, c: column })]
      if (cell?.t === 'n') cell.z = '"$"#,##0.00'
    }
  })
}
const dateLabel = (value: string) => value ? new Date(`${value}T00:00:00`).toLocaleDateString('en-CA', { dateStyle: 'medium' }) : '—'
const monthLabel = (value: string) => value === 'Unknown date' ? value : new Date(`${value}-01T00:00:00`).toLocaleDateString('en-CA', { month: 'long', year: 'numeric' })
const isValidExpenseDate = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}
const triggerDownload = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
const errorMessage = (error: unknown, fallback: string) => {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message)
  return fallback
}
const attachmentFromDataUrl = (dataUrl: string, fallbackType: string) => {
  const separator = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || separator < 0) throw new Error('Saved receipt data is invalid')
  const metadata = dataUrl.slice(5, separator)
  const content = dataUrl.slice(separator + 1)
  const mimeType = metadata.split(';')[0] || fallbackType || 'application/octet-stream'
  const binary = metadata.toLowerCase().includes(';base64')
    ? atob(content)
    : decodeURIComponent(content)
  const bytes = metadata.toLowerCase().includes(';base64')
    ? Uint8Array.from(binary, (character) => character.charCodeAt(0))
    : new TextEncoder().encode(binary)
  return { bytes, mimeType, blob: new Blob([bytes], { type: mimeType }) }
}
function ImageReceiptPreview({ expense }: { expense: ExpenseRecord }) {
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<{ source: string; url: string; blob: Blob } | null>(null)
  const [unavailablePreviewSource, setUnavailablePreviewSource] = useState<string | null>(null)
  const receiptPath = expense.receiptPath
    || (expense.attachmentAvailable || expense.attachmentName || expense.attachmentType
      ? getReceiptPath(expense.id)
      : null)
  const previewSource = expense.attachmentData || receiptPath
  const previewUrl = expense.attachmentData
    || (preview?.source === previewSource ? preview.url : null)
  useEffect(() => {
    let active = true
    let objectUrl: string | null = null
    if (!expense.attachmentData && receiptPath) {
      void loadFullSizeReceipt({
        attachmentData: expense.attachmentData,
        attachmentType: expense.attachmentType,
        receiptPath,
      })
        .then((blob) => {
          const url = URL.createObjectURL(blob)
          if (!active) {
            URL.revokeObjectURL(url)
            return
          }
          objectUrl = url
          setPreview({ source: receiptPath, url, blob })
          setUnavailablePreviewSource(null)
        })
        .catch((reason: unknown) => {
          console.error('Could not load original receipt preview:', reason)
          if (active) {
            setUnavailablePreviewSource(previewSource)
            setError(errorMessage(reason, 'Could not load the original receipt.'))
          }
        })
    }
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [expense.attachmentData, expense.attachmentType, previewSource, receiptPath])

  const openOriginal = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    setError('')
    const newWindow = window.open('about:blank', '_blank')
    if (!newWindow) {
      setError('Allow pop-ups to open the full-size receipt.')
      return
    }
    newWindow.opener = null
    const openBlob = Promise.resolve().then(() => {
      if (expense.attachmentData) {
        return attachmentFromDataUrl(expense.attachmentData, expense.attachmentType).blob
      }
      if (preview?.source === receiptPath) return preview.blob
      return loadFullSizeReceipt({
        attachmentData: expense.attachmentData,
        attachmentType: expense.attachmentType,
        receiptPath,
      })
    })
    void openBlob.then((blob) => {
      const url = URL.createObjectURL(blob)
      newWindow.location.href = url
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }).catch((reason: unknown) => {
      newWindow.close()
      console.error('Could not open original receipt:', reason)
      setError(errorMessage(reason, 'Could not open the original receipt.'))
    })
  }

  return (
    <>
      <a
        href="#receipt"
        aria-label={`Open full-size receipt for ${expense.merchant || 'unnamed merchant'}`}
        onClick={openOriginal}
      >
        {previewUrl
          ? <img
              src={previewUrl}
              alt={`Receipt for ${expense.merchant || 'unnamed merchant'}`}
              loading="lazy"
              decoding="async"
              className="max-h-32 max-w-full rounded-xl object-contain ring-1 ring-stone-200"
            />
          : <span className="flex h-32 w-48 max-w-full items-center justify-center rounded-xl bg-stone-100 px-3 text-center text-xs text-stone-500 ring-1 ring-stone-200">
              {unavailablePreviewSource === previewSource ? 'Receipt preview unavailable' : 'Loading receipt…'}
            </span>}
        <span className="mt-1 block text-xs font-semibold text-amber-900">Open full-size receipt</span>
      </a>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </>
  )
}
function FullSizeReceiptLink({ expense }: { expense: ExpenseRecord }) {
  const [error, setError] = useState('')
  const receiptPath = expense.receiptPath
    || (expense.attachmentAvailable || expense.attachmentName || expense.attachmentType
      ? getReceiptPath(expense.id)
      : null)
  const openOriginal = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    setError('')
    const newWindow = window.open('about:blank', '_blank')
    if (!newWindow) {
      setError('Allow pop-ups to open the full-size receipt.')
      return
    }
    newWindow.opener = null
    void loadFullSizeReceipt({
      attachmentData: expense.attachmentData,
      attachmentType: expense.attachmentType,
      receiptPath,
    }).then((blob) => {
      const url = URL.createObjectURL(blob)
      newWindow.location.href = url
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }).catch((reason: unknown) => {
      newWindow.close()
      console.error('Could not open original receipt:', reason)
      setError(errorMessage(reason, 'Could not open the original receipt.'))
    })
  }
  return (
    <>
      <a href="#receipt" onClick={openOriginal} className="text-sm font-semibold text-amber-900 underline">
        Open receipt{expense.attachmentName ? `: ${expense.attachmentName}` : ''}
      </a>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
    </>
  )
}
type PackagedReceipt = {
  filename: string
  isImage: boolean
  thumbnail?: { bytes: Uint8Array; width: number; height: number }
}
const createReceiptThumbnail = async (blob: Blob) => {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('The browser could not decode this receipt image for a thumbnail'))
      image.src = url
    })
    const scale = Math.min(1, 100 / image.naturalWidth, 100 / image.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not create a receipt thumbnail')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const thumbnail = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Could not encode a receipt thumbnail')), 'image/jpeg', 0.72)
    })
    return { bytes: new Uint8Array(await thumbnail.arrayBuffer()), width: canvas.width, height: canvas.height }
  } finally {
    URL.revokeObjectURL(url)
  }
}
const appendStyleEntry = (xml: string, tag: string, entry: string) => {
  const expression = new RegExp(`<${tag} count="(\\d+)">([\\s\\S]*?)</${tag}>`)
  const updated = xml.replace(expression, (_collection, count: string, children: string) => (
    `<${tag} count="${Number(count) + 1}">${children}${entry}</${tag}>`
  ))
  if (updated === xml) throw new Error(`Could not add workbook ${tag} formatting`)
  return updated
}
const styleWorkbookHeaders = async (workbook: JSZip) => {
  const stylesFile = workbook.file('xl/styles.xml')
  if (!stylesFile) throw new Error('Could not style the accountant workbook')
  let styles = await stylesFile.async('string')
  styles = appendStyleEntry(styles, 'fonts', '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>')
  styles = appendStyleEntry(styles, 'fills', '<fill><patternFill patternType="solid"><fgColor rgb="FF78350F"/><bgColor indexed="64"/></patternFill></fill>')
  styles = appendStyleEntry(styles, 'cellXfs', '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>')
  workbook.file('xl/styles.xml', styles)
  for (const sheetPath of ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml']) {
    const sheetFile = workbook.file(sheetPath)
    if (!sheetFile) throw new Error('Could not format the accountant workbook sheets')
    const sheet = await sheetFile.async('string')
    const styledSheet = sheet.replace(/(<row\b[^>]*\br="1"[^>]*>[\s\S]*?<\/row>)/, (row) => row.replace(/<c\b([^>]*)>/g, (cell, attributes: string) => (
      /\bs=/.test(attributes) ? cell : `<c${attributes} s="1">`
    )))
    workbook.file(sheetPath, styledSheet)
  }
}
const addWorkbookThumbnails = async (workbook: JSZip, thumbnails: Array<{ row: number; bytes: Uint8Array; width: number; height: number }>) => {
  if (thumbnails.length === 0) return
  const sheetPath = 'xl/worksheets/sheet1.xml'
  const sheetFile = workbook.file(sheetPath)
  const contentTypesFile = workbook.file('[Content_Types].xml')
  if (!sheetFile || !contentTypesFile) throw new Error('Could not add receipt thumbnails to the workbook')

  const relationshipsPath = 'xl/worksheets/_rels/sheet1.xml.rels'
  const relationshipsFile = workbook.file(relationshipsPath)
  let relationships = relationshipsFile
    ? await relationshipsFile.async('string')
    : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
  const relationshipIds = [...relationships.matchAll(/\bId="rId(\d+)"/g)].map((match) => Number(match[1]))
  const drawingId = `rId${Math.max(0, ...relationshipIds) + 1}`
  relationships = relationships.replace('</Relationships>', `<Relationship Id="${drawingId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`)
  workbook.file(relationshipsPath, relationships)

  let drawingRelationships = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  let drawingContent = '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
  thumbnails.forEach((thumbnail, index) => {
    const imageId = `rId${index + 1}`
    const imageName = `image${index + 1}.jpg`
    const extentWidth = thumbnail.width * 9525
    const extentHeight = thumbnail.height * 9525
    workbook.file(`xl/media/${imageName}`, thumbnail.bytes, { compression: 'STORE' })
    drawingRelationships += `<Relationship Id="${imageId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${imageName}"/>`
    drawingContent += `<xdr:oneCellAnchor><xdr:from><xdr:col>8</xdr:col><xdr:colOff>1400000</xdr:colOff><xdr:row>${thumbnail.row - 1}</xdr:row><xdr:rowOff>95000</xdr:rowOff></xdr:from><xdr:ext cx="${extentWidth}" cy="${extentHeight}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${index + 1}" name="Receipt thumbnail ${index + 1}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="${imageId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${extentWidth}" cy="${extentHeight}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`
  })
  drawingContent += '</xdr:wsDr>'
  drawingRelationships += '</Relationships>'
  workbook.file('xl/drawings/drawing1.xml', drawingContent)
  workbook.file('xl/drawings/_rels/drawing1.xml.rels', drawingRelationships)

  const sheet = await sheetFile.async('string')
  workbook.file(sheetPath, sheet.replace('</worksheet>', `<drawing r:id="${drawingId}"/></worksheet>`))
  let contentTypes = await contentTypesFile.async('string')
  if (!contentTypes.includes('Extension="jpg"')) {
    contentTypes = contentTypes.replace('</Types>', '<Default Extension="jpg" ContentType="image/jpeg"/></Types>')
  }
  contentTypes = contentTypes.replace('</Types>', '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>')
  workbook.file('[Content_Types].xml', contentTypes)
}
const sortedByExpenseDate = (items: ExpenseRecord[]) => [...items].sort((a, b) => {
  const dateDifference = b.date.localeCompare(a.date)
  return dateDifference || b.createdAt.localeCompare(a.createdAt)
})

function ExpenseTracker({ expenses, onExpensesChange }: ExpenseTrackerProps) {
  const [draft, setDraft] = useState<ExpenseDraft | null>(null)
  const [pendingReceiptData, setPendingReceiptData] = useState<string | null>(null)
  const [selectedExpense, setSelectedExpense] = useState<ExpenseRecord | null>(null)
  const [scan, setScan] = useState<ScanState | null>(null)
  const isScanning = scan !== null
  const scanInProgressRef = useRef(false)
  const savingExpenseRef = useRef(false)
  const pendingExpenseIdentityRef = useRef<{ id: string; createdAt: string } | null>(null)
  const [isSavingExpense, setIsSavingExpense] = useState(false)
  const [processingMessage, setProcessingMessage] = useState('')
  const [receiptError, setReceiptError] = useState('')
  const [retryFile, setRetryFile] = useState<File | null>(null)
  const [addExpensesExpanded, setAddExpensesExpanded] = useState(false)
  const [overviewExpanded, setOverviewExpanded] = useState(false)
  const [expandedExpenseIds, setExpandedExpenseIds] = useState<Set<string>>(() => new Set())
  const [monthlySpendingExpanded, setMonthlySpendingExpanded] = useState(false)
  const [categoryFilter, setCategoryFilter] = useState('All categories')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')
  const [monthFilter, setMonthFilter] = useState('')
  const [yearFilter, setYearFilter] = useState('')
  const [selectedQuarter, setSelectedQuarter] = useState(() => `Q${Math.floor(new Date().getMonth() / 3) + 1}`)
  const [selectedQuarterYear, setSelectedQuarterYear] = useState(() => String(new Date().getFullYear()))
  const [isExporting, setIsExporting] = useState(false)
  const [exportMessage, setExportMessage] = useState('')
  const [exportError, setExportError] = useState('')
  const [editingExpenseId, setEditingExpenseId] = useState<string | null>(null)
  const [editingDraft, setEditingDraft] = useState<ExpenseDraft | null>(null)
  const [deleteExpenseId, setDeleteExpenseId] = useState<string | null>(null)

  const selectReceipt = async (file: File) => {
    if (scanInProgressRef.current) return
    scanInProgressRef.current = true
    const isPdf = file.type === 'application/pdf'
    let previewUrl: string | null = null
    pendingExpenseIdentityRef.current = null
    setScan({ fileName: file.name, isPdf, previewUrl, stage: 'compressing', uploadFraction: 0 })
    setReceiptError(''); setRetryFile(file); setDraft(null); setPendingReceiptData(null); setProcessingMessage('')
    try {
      const originalReceiptData = await withTimeout(
        readDataUrl(file),
        CLIENT_TIMEOUT_MS,
        'Reading the original receipt timed out.',
      )
      const onProgress = (progress: ScanProgress) => setScan((current) => current ? { ...current, ...progress } : current)
      const result = await scanReceipt(file, onProgress, (preparedFile) => {
        if (!preparedFile.type.startsWith('image/')) return
        previewUrl = URL.createObjectURL(preparedFile)
        setScan((current) => current ? { ...current, previewUrl } : current)
      })
      setScan((current) => current ? { ...current, stage: 'done', uploadFraction: 1 } : current)
      const donePauseMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? DONE_REDUCED_MOTION_MS : DONE_ANIMATION_MS
      await new Promise<void>((resolve) => { setTimeout(resolve, donePauseMs) })
      setDraft({
        ...emptyDraft,
        ...receiptToDraft(result.receipt),
        attachmentName: result.attachmentName,
        attachmentType: result.attachmentType,
        attachmentData: '',
        thumbnailData: result.thumbnailData,
      })
      setPendingReceiptData(originalReceiptData)
      setProcessingMessage('Receipt information found. Review the fields before saving.')
    } catch (error) {
      setReceiptError(errorMessage(error, 'Receipt scanning failed. Please try again.'))
      setProcessingMessage('Receipt scanning failed.')
    } finally {
      setScan(null)
      if (previewUrl) URL.revokeObjectURL(previewUrl)
      scanInProgressRef.current = false
    }
  }
  const captureButtonClass = `flex flex-col items-center justify-center rounded-2xl bg-stone-50 p-5 text-center ring-1 ring-stone-200 transition ${isScanning ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-amber-50'}`
  const updateDraft = (field: ExpenseDraftField, value: string) => setDraft((current) => current ? { ...current, [field]: value } : current)
  const startManualEntry = () => {
    setReceiptError('')
    setRetryFile(null)
    setPendingReceiptData(null)
    pendingExpenseIdentityRef.current = null
    setProcessingMessage('Enter the subtotal and GST amount. PST is optional.')
    setDraft({ ...emptyDraft, category: '' })
  }
  const cancelExpenseDraft = () => {
    setDraft(null)
    setPendingReceiptData(null)
    setRetryFile(null)
    pendingExpenseIdentityRef.current = null
    setReceiptError('')
  }
  const saveExpense = async () => {
    if (!draft || savingExpenseRef.current) return
    const subtotal = draft.subtotal.trim()
      ? draft.subtotal
      : calculateMissingSubtotal(draft.subtotal, draft.total, draft.gst, draft.pst)
    if (!isValidRequiredAmount(subtotal)) {
      setReceiptError(draft.subtotal.trim()
        ? 'Subtotal is invalid.'
        : 'Enter a subtotal or a total so the subtotal can be calculated.')
      return
    }
    if (!isValidRequiredAmount(draft.gst)) {
      setReceiptError('GST is missing or invalid.')
      return
    }
    savingExpenseRef.current = true
    setIsSavingExpense(true)
    setReceiptError('')
    try {
      const attachmentData = draft.attachmentData || pendingReceiptData || ''
      const thumbnailData = attachmentData && draft.attachmentType.startsWith('image/')
        ? draft.thumbnailData ?? await withTimeout(
          createReceiptThumbnailDataUrl(attachmentData, draft.attachmentType),
          CLIENT_TIMEOUT_MS,
          'Preparing the receipt thumbnail timed out. Please try saving again.',
        )
        : undefined
      const identity = pendingExpenseIdentityRef.current ??= {
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
      }
      await withTimeout(onExpensesChange([{
        ...draft,
        attachmentData,
        subtotal,
        thumbnailData,
        id: identity.id,
        createdAt: identity.createdAt,
      }, ...expenses]), CLIENT_TIMEOUT_MS, 'Saving locally is taking too long. Your receipt may still finish saving; retrying will not create a duplicate.')
      pendingExpenseIdentityRef.current = null
      setDraft(null); setPendingReceiptData(null); setRetryFile(null); setProcessingMessage('')
    } catch (error) {
      console.error('Could not save expense locally:', error)
      setRetryFile(null)
      setReceiptError(errorMessage(error, 'Could not save expense locally.'))
    } finally {
      savingExpenseRef.current = false
      setIsSavingExpense(false)
    }
  }
  const startEditingExpense = (expense: ExpenseRecord) => {
    setReceiptError('')
    setEditingExpenseId(expense.id)
    setEditingDraft({ ...expense, category: canonicalCategory(expense.category) })
  }
  const updateEditingDraft = (field: ExpenseDraftField, value: string) => setEditingDraft((current) => current ? { ...current, [field]: value } : current)
  const replaceEditingAttachment = async (file: File) => {
    try {
      const attachmentType = file.type || 'application/octet-stream'
      const thumbnailData = attachmentType.startsWith('image/')
        ? await withTimeout(
          createReceiptThumbnailDataUrlFromBlob(file),
          CLIENT_TIMEOUT_MS,
          'Preparing the receipt thumbnail timed out',
        )
        : undefined
      const attachmentData = await withTimeout(readDataUrl(file), CLIENT_TIMEOUT_MS, 'Attaching receipt timed out')
      setEditingDraft((current) => current
        ? { ...current, attachmentName: file.name, attachmentType, attachmentData, thumbnailData }
        : current)
    } catch (error) {
      setReceiptError(error instanceof Error ? error.message : 'Could not replace the receipt attachment.')
    }
  }
  const saveEditedExpense = async () => {
    if (!editingExpenseId || !editingDraft) return
    try {
      const subtotal = editingDraft.subtotal.trim()
        ? editingDraft.subtotal
        : calculateMissingSubtotal(editingDraft.subtotal, editingDraft.total, editingDraft.gst, editingDraft.pst)
      await onExpensesChange(expenses.map((expense) => expense.id === editingExpenseId
        ? { ...editingDraft, subtotal, id: expense.id, createdAt: expense.createdAt }
        : expense))
      setEditingExpenseId(null)
      setEditingDraft(null)
    } catch (error) {
      console.error('Could not save edited expense locally:', error)
      setReceiptError(error instanceof Error ? error.message : 'Could not save edited expense locally.')
    }
  }
  const cancelEdit = () => {
    setEditingExpenseId(null)
    setEditingDraft(null)
  }
  const confirmDelete = async () => {
    if (!deleteExpenseId) return
    try {
      await onExpensesChange(expenses.filter((expense) => expense.id !== deleteExpenseId), deleteExpenseId)
      setDeleteExpenseId(null)
    } catch (error) {
      console.error('Could not save expense deletion locally:', error)
      setReceiptError(error instanceof Error ? error.message : 'Could not save expense deletion locally.')
    }
  }
  const clearFilters = () => {
    setCategoryFilter('All categories')
    setStartDate('')
    setEndDate('')
    setMonthFilter('')
    setYearFilter('')
  }
  const filteredExpenses = sortedByExpenseDate(expenses.filter((expense) => {
    if (categoryFilter !== 'All categories' && canonicalCategory(expense.category) !== categoryFilter) return false
    if (startDate && expense.date < startDate) return false
    if (endDate && expense.date > endDate) return false
    if (monthFilter && expense.date.slice(0, 7) !== monthFilter) return false
    if (yearFilter && expense.date.slice(0, 4) !== yearFilter) return false
    return true
  }))
  const filteredTotal = filteredExpenses.reduce((sum, expense) => sum + amountInCents(expense.total), 0)
  const quarterExpenses = getExpensesForQuarter(expenses, selectedQuarter, selectedQuarterYear, isValidExpenseDate)
  const quarterCategories = CATEGORIES.map((category) => {
    const items = quarterExpenses.filter((expense) => canonicalCategory(expense.category) === category)
    return {
      category,
      count: items.length,
      total: items.reduce((sum, expense) => sum + amountInCents(expense.total), 0),
      gst: items.reduce((sum, expense) => sum + amountInCents(expense.gst), 0),
      pst: items.reduce((sum, expense) => sum + amountInCents(expense.pst), 0),
    }
  })
  const quarterYears = [...new Set([String(new Date().getFullYear()), ...expenses
    .filter((expense) => isValidExpenseDate(expense.date))
    .map((expense) => expense.date.slice(0, 4))])]
    .sort((a, b) => b.localeCompare(a))
  const quarterTotal = quarterExpenses.reduce((sum, expense) => sum + amountInCents(expense.total), 0)
  const quarterGst = quarterExpenses.reduce((sum, expense) => sum + amountInCents(expense.gst), 0)
  const quarterPst = quarterExpenses.reduce((sum, expense) => sum + amountInCents(expense.pst), 0)
  const exportAccountantFiles = async () => {
    setIsExporting(true)
    setExportMessage('')
    setExportError('')
    let receiptReferenceCount = 0
    let retrievedReceiptCount = 0
    let receiptFailureCount = 0
    try {
      const zipFilename = `FWF_Hauling_${selectedQuarter}_${selectedQuarterYear}_Accountant_Export.zip`
      const exportZip = new JSZip()
      const receiptsFolder = exportZip.folder('Original_Receipts')
      if (!receiptsFolder) throw new Error('Could not create the original receipts folder.')
      const referencedExpenses = quarterExpenses.filter((expense) => getReceiptPathsForExport(expense).length > 0)
      const referencedExpenseIds = referencedExpenses.map((expense) => expense.id)
      receiptReferenceCount = referencedExpenses.length
      const receiptFilesByExpense = new Map<string, PackagedReceipt>()
      const usedFilenames = new Set<string>()
      const unavailableReceipts: string[] = []
      const unavailableThumbnails: string[] = []

      const receiptResults = await mapWithConcurrency(
        referencedExpenses,
        ACCOUNTANT_EXPORT_RECEIPT_CONCURRENCY,
        async (expense) => {
          try {
            const receiptPaths = getReceiptPathsForExport(expense)
            let attachment: ReturnType<typeof attachmentFromDataUrl>
            if (expense.attachmentData) {
              attachment = attachmentFromDataUrl(expense.attachmentData, expense.attachmentType)
            } else {
              const original = await loadFullSizeReceipt({
                attachmentData: '',
                attachmentType: expense.attachmentType,
                receiptPath: receiptPaths[0],
              })
              attachment = {
                bytes: new Uint8Array(await original.arrayBuffer()),
                mimeType: original.type || expense.attachmentType,
                blob: original,
              }
            }
            const originalName = expense.attachmentName.split(/[\\/]/).pop() || 'receipt'
            const mimeType = attachment.mimeType || expense.attachmentType || 'application/octet-stream'
            await validateOriginalReceipt(attachment.blob, mimeType, originalName)
            let thumbnail: PackagedReceipt['thumbnail']
            let thumbnailError: string | null = null
            if (mimeType.startsWith('image/')) {
              try {
                thumbnail = await createReceiptThumbnail(attachment.blob)
              } catch (error) {
                thumbnailError = `${expense.merchant || 'Unnamed merchant'} (${expense.date}, ${expense.attachmentName || 'receipt'}): ${errorMessage(error, 'Could not create thumbnail')}`
              }
            }
            return {
              expense,
              attachmentBytes: attachment.bytes,
              originalName,
              mimeType,
              thumbnail,
              thumbnailError,
            }
          } catch (error) {
            return { expense, error }
          }
        },
      )

      for (const result of receiptResults) {
        if ('error' in result) {
          unavailableReceipts.push(
            `${result.expense.merchant || 'Unnamed merchant'}, ${result.expense.date}, expense ID ${result.expense.id}: ${errorMessage(result.error, 'Could not retrieve the original receipt.')}`,
          )
          continue
        }
        const { expense, attachmentBytes, originalName, mimeType, thumbnail, thumbnailError } = result
        const datePart = isValidExpenseDate(expense.date) ? expense.date : 'Unknown_Date'
        const filename = getUniqueReceiptFilename(
          datePart,
          expense.merchant || 'Unknown_Merchant',
          originalName,
          mimeType,
          usedFilenames,
        )
        receiptsFolder.file(filename, attachmentBytes, { compression: 'STORE' })
        const receipt: PackagedReceipt = {
          filename,
          isImage: mimeType.startsWith('image/'),
          thumbnail,
        }
        if (thumbnailError) unavailableThumbnails.push(thumbnailError)
        receiptFilesByExpense.set(expense.id, receipt)
        retrievedReceiptCount += 1
      }
      receiptResults.length = 0

      receiptFailureCount = unavailableReceipts.length
      if (unavailableReceipts.length > 0) {
        setExportError(
          `Export not created. Expenses: ${quarterExpenses.length}; receipt references: ${receiptReferenceCount}; originals retrieved: ${retrievedReceiptCount}; failures: ${receiptFailureCount}.\n${unavailableReceipts.join('\n')}`,
        )
        return
      }

      const transactionHeaders = ['Date', 'Merchant', 'Category', 'Description', 'Subtotal', 'GST', 'PST', 'Total', 'Receipt']
      const transactionRows = quarterExpenses.map((expense) => {
        const receipt = receiptFilesByExpense.get(expense.id)
        const hasReference = referencedExpenseIds.includes(expense.id)
        const receiptLabel = !hasReference
          ? 'No receipt attached'
          : !receipt
          ? 'Receipt unavailable'
          : receipt.thumbnail
            ? 'Open full-size original'
            : receipt.isImage
              ? 'Open original (thumbnail unavailable)'
              : 'Open original document'
        return [
          expense.date,
          expense.merchant,
          canonicalCategory(expense.category),
          expense.description,
          exportAmount(expense.subtotal),
          exportAmount(expense.gst),
          exportAmount(expense.pst),
          exportAmount(expense.total),
          receiptLabel,
        ]
      })
      const workbook = XLSX.utils.book_new()
      const individualSheet = XLSX.utils.aoa_to_sheet([transactionHeaders, ...transactionRows])
      individualSheet['!cols'] = [{ wch: 14 }, { wch: 24 }, { wch: 34 }, { wch: 38 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 42 }]
      individualSheet['!rows'] = [{ hpt: 28 }, ...quarterExpenses.map(() => ({ hpt: 78 }))]
      individualSheet['!views'] = [{ state: 'frozen', ySplit: 1, topLeftCell: 'A2', activePane: 'bottomLeft' }]
      formatCurrencyColumns(individualSheet, [4, 5, 6, 7], transactionRows.length + 1)
      const thumbnails: Array<{ row: number; bytes: Uint8Array; width: number; height: number }> = []
      quarterExpenses.forEach((expense, index) => {
        const receipt = receiptFilesByExpense.get(expense.id)
        const receiptCell = individualSheet[XLSX.utils.encode_cell({ r: index + 1, c: 8 })]
        if (receipt && receiptCell) {
          receiptCell.l = {
            Target: `Original_Receipts/${receipt.filename}`,
            Tooltip: 'Open the full-size original receipt',
          }
          if (receipt.thumbnail) thumbnails.push({ row: index + 2, ...receipt.thumbnail })
        }
      })
      XLSX.utils.book_append_sheet(workbook, individualSheet, 'Individual Expenses')
      const categoryRows = [
        ['Category', 'Number of expenses', 'Total expenses', 'Total GST', 'Total PST'],
        ...quarterCategories.map(({ category, count, total, gst, pst }) => [category, count, total / 100, gst / 100, pst / 100]),
      ]
      const categorySheet = XLSX.utils.aoa_to_sheet(categoryRows)
      categorySheet['!cols'] = [{ wch: 42 }, { wch: 22 }, { wch: 18 }, { wch: 16 }, { wch: 16 }]
      categorySheet['!rows'] = [{ hpt: 28 }, ...quarterCategories.map(() => ({ hpt: 22 }))]
      formatCurrencyColumns(categorySheet, [2, 3, 4], categoryRows.length)
      XLSX.utils.book_append_sheet(workbook, categorySheet, 'Category Summary')
      const summarySheet = XLSX.utils.aoa_to_sheet([
        ['Quarterly Tax Summary', ''],
        ['Business name', 'FWF Hauling'],
        ['Quarter and year', `${selectedQuarter} ${selectedQuarterYear}`],
        ['Total expenses', quarterTotal / 100],
        ['Total GST', quarterGst / 100],
        ['Total PST', quarterPst / 100],
        ['Number of transactions', quarterExpenses.length],
      ])
      summarySheet['!cols'] = [{ wch: 40 }, { wch: 26 }]
      summarySheet['!rows'] = [{ hpt: 28 }, ...Array.from({ length: 6 }, () => ({ hpt: 24 }))]
      for (const cellAddress of ['B4', 'B5', 'B6']) {
        const cell = summarySheet[cellAddress]
        if (cell?.t === 'n') cell.z = '"$"#,##0.00'
      }
      XLSX.utils.book_append_sheet(workbook, summarySheet, 'Quarterly Tax Summary')
      const spreadsheet = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' })
      const workbookZip = await JSZip.loadAsync(spreadsheet)
      await styleWorkbookHeaders(workbookZip)
      await addWorkbookThumbnails(workbookZip, thumbnails)
      const workbookBytes = await workbookZip.generateAsync({
        type: 'uint8array',
        compression: 'DEFLATE',
        compressionOptions: { level: 6 },
      })
      exportZip.file('Expense_Report.xlsx', workbookBytes, { compression: 'STORE' })
      const readBackWorkbook = XLSX.read(workbookBytes, { type: 'array' })
      const readBackIndividualSheet = readBackWorkbook.Sheets['Individual Expenses']
      if (!readBackIndividualSheet) throw new Error('The workbook is missing the Individual Expenses worksheet.')
      const expectedReceiptLinks = referencedExpenses.map((expense) => {
        const receipt = receiptFilesByExpense.get(expense.id)
        if (!receipt) throw new Error(`The original receipt for expense ${expense.id} was not packaged.`)
        return { expenseId: expense.id, target: `Original_Receipts/${receipt.filename}` }
      })
      const actualReceiptLinks = referencedExpenses.map((expense) => {
        const expenseIndex = quarterExpenses.findIndex((quarterExpense) => quarterExpense.id === expense.id)
        const receiptCell = readBackIndividualSheet[XLSX.utils.encode_cell({ r: expenseIndex + 1, c: 8 })]
        return { expenseId: expense.id, target: receiptCell?.l?.Target ?? '' }
      })
      const individualRange = readBackIndividualSheet['!ref']
        ? XLSX.utils.decode_range(readBackIndividualSheet['!ref'])
        : { e: { r: 0 } }
      const archiveEntryNames = Object.keys(exportZip.files).filter((path) => !path.endsWith('/'))
      assertAccountantExportIntegrity({
        expenseCount: quarterExpenses.length,
        expenseRowCount: individualRange.e.r,
        referencedExpenseIds,
        packagedExpenseIds: [...receiptFilesByExpense.keys()],
        expectedReceiptLinks,
        actualReceiptLinks,
        archiveEntryNames,
        worksheetNames: readBackWorkbook.SheetNames,
      })
      const archive = await exportZip.generateAsync({ type: 'blob', compression: 'STORE' })
      triggerDownload(archive, zipFilename)
      setExportMessage(`Export complete. Expenses: ${quarterExpenses.length}; receipt references: ${receiptReferenceCount}; originals retrieved: ${retrievedReceiptCount}; failures: 0. ZIP download started: ${zipFilename}`)
      const exportWarnings = [
        unavailableThumbnails.length > 0
          ? `Original receipts are included, but thumbnails could not be created for:\n${unavailableThumbnails.join('\n')}`
          : '',
      ].filter(Boolean)
      if (exportWarnings.length > 0) {
        setExportError(exportWarnings.join('\n\n'))
      }
    } catch (error) {
      console.error('Could not export accountant files:', error)
      const reason = error instanceof Error ? error.message : 'Could not create the accountant export.'
      setExportError(`Export not created. Expenses: ${quarterExpenses.length}; receipt references: ${receiptReferenceCount}; originals retrieved: ${retrievedReceiptCount}; receipt failures: ${receiptFailureCount}. ${reason}`)
    } finally {
      setIsExporting(false)
    }
  }
  const monthlyTotals = [...filteredExpenses.reduce((totals, expense) => {
    const month = expense.date.slice(0, 7) || 'Unknown date'
    totals.set(month, (totals.get(month) ?? 0) + amountInCents(expense.total))
    return totals
  }, new Map<string, number>())]
    .sort(([a], [b]) => b.localeCompare(a))
  const yearlyTotals = [...filteredExpenses.reduce((totals, expense) => {
    const year = expense.date.slice(0, 4) || 'Unknown date'
    totals.set(year, (totals.get(year) ?? 0) + amountInCents(expense.total))
    return totals
  }, new Map<string, number>())]
    .sort(([a], [b]) => b.localeCompare(a))
  const editingSubtotal = editingDraft
    ? editingDraft.subtotal.trim() || calculateMissingSubtotal(editingDraft.subtotal, editingDraft.total, editingDraft.gst, editingDraft.pst)
    : ''
  if (editingExpenseId && editingDraft) return (
    <section className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 sm:p-6">
      <div className="mb-5 flex items-start justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.2em] text-stone-500">Saved expense</p><h2 className="text-2xl font-black text-stone-900">Edit Expense</h2></div><PencilSquareIcon className="h-5 w-5 text-amber-900" /></div>
      {receiptError && <p role="alert" className="mb-3 text-sm text-red-700">{receiptError}</p>}
      <div className="grid gap-3 sm:grid-cols-2">{[['merchant', 'Merchant / Supplier'], ['date', 'Expense date'], ['subtotal', 'Subtotal'], ['gst', 'GST'], ['pst', 'PST (optional)'], ['total', 'Total']].map(([field, label]) => <label key={field} className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">{field === 'subtotal' && !editingDraft.subtotal.trim() && editingSubtotal ? 'Subtotal (calculated)' : label}</span><input type={field === 'date' ? 'date' : field === 'merchant' ? 'text' : 'number'} step={field === 'merchant' ? undefined : '0.01'} value={field === 'subtotal' ? editingSubtotal : editingDraft[field as ExpenseDraftField]} onChange={(event) => updateEditingDraft(field as ExpenseDraftField, event.target.value)} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none focus:border-amber-700" /></label>)}
        <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Expense category</span><select value={editingDraft.category} onChange={(event) => updateEditingDraft('category', event.target.value)} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none">{CATEGORIES.map((category) => <option key={category}>{category}</option>)}</select></label>
        <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200 sm:col-span-2"><span className="mb-2 block text-sm font-semibold">Description / Notes</span><textarea value={editingDraft.description} onChange={(event) => updateEditingDraft('description', event.target.value)} rows={3} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none" /></label>
        <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200 sm:col-span-2"><span className="mb-2 block text-sm font-semibold">Receipt photo or document</span><input type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif,application/pdf,.pdf" onChange={(event) => event.target.files?.[0] && void replaceEditingAttachment(event.target.files[0])} className="block w-full text-sm text-stone-700" /><span className="mt-2 block text-xs text-stone-500">Attached: {editingDraft.attachmentName || 'None'}</span></label>
      </div>
      {editingDraft.attachmentData && <div className="mt-4 overflow-hidden rounded-2xl bg-stone-100 ring-1 ring-stone-200">{editingDraft.attachmentType === 'application/pdf' ? <iframe title={editingDraft.attachmentName} src={editingDraft.attachmentData} className="h-[min(70vh,720px)] w-full" /> : <img src={editingDraft.attachmentData} alt={editingDraft.attachmentName} loading="lazy" decoding="async" className="max-h-[720px] w-full object-contain" />}</div>}
      <div className="mt-5 flex flex-wrap items-center gap-3"><button type="button" onClick={cancelEdit} className="rounded-2xl bg-stone-200 px-4 py-3 text-sm font-semibold text-stone-800">Cancel</button><button type="button" onClick={saveEditedExpense} className="flex items-center gap-2 rounded-2xl bg-amber-900 px-4 py-3 text-sm font-semibold text-white"><CheckCircleIcon className="h-5 w-5" />Save Changes</button></div>
    </section>
  )

  if (selectedExpense) return (
    <section className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 sm:p-6">
      <button type="button" onClick={() => setSelectedExpense(null)} className="mb-5 text-sm font-semibold text-amber-900">Back to Expenses</button>
      <h2 className="mb-5 text-2xl font-black text-stone-900">{selectedExpense.merchant || 'Unnamed merchant'}</h2>
      <div className="grid gap-3 sm:grid-cols-2">{[['Date', dateLabel(selectedExpense.date)], ['Category', canonicalCategory(selectedExpense.category)], ['Subtotal', formatAmount(selectedExpense.subtotal)], ['GST', formatAmount(selectedExpense.gst)], ['PST', formatAmount(selectedExpense.pst)], ['Total', formatAmount(selectedExpense.total)], ['Payment method', selectedExpense.paymentMethod || '—'], ['Currency', selectedExpense.currency || '—'], ['Receipt number', selectedExpense.invoiceNumber || '—'], ['Description', selectedExpense.description || '—'], ['Line items', selectedExpense.lineItems || '—']].map(([label, value]) => <div key={label} className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><p className="text-xs font-semibold text-stone-500">{label}</p><p className="mt-1 whitespace-pre-wrap text-sm font-semibold text-stone-900">{value}</p></div>)}</div>
      <div className="mt-5 overflow-hidden rounded-2xl bg-stone-100 ring-1 ring-stone-200">{selectedExpense.attachmentType === 'application/pdf' ? <iframe title={selectedExpense.attachmentName} src={selectedExpense.attachmentData} className="h-[min(70vh,720px)] w-full" /> : <img src={selectedExpense.attachmentData} alt={selectedExpense.attachmentName} loading="lazy" decoding="async" className="max-h-[720px] w-full object-contain" />}</div>
      <p className="mt-2 text-xs text-stone-500">Attached: {selectedExpense.attachmentName}</p>
    </section>
  )

  if (draft) return (
    <section className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 sm:p-6">
      <div className="mb-5 flex items-start justify-between gap-3"><div><p className="text-xs font-semibold uppercase tracking-[0.2em] text-stone-500">{draft.attachmentName ? 'Review before saving' : 'Manual entry'}</p><h2 className="text-2xl font-black text-stone-900">{draft.attachmentName ? 'Check receipt details' : 'New Expense'}</h2><p className="mt-1 text-sm text-stone-500">{draft.attachmentName ? 'Subtotal and GST are required; PST is optional.' : 'Enter expense details. Subtotal and GST are required; PST and receipt attachment are optional.'}</p><p className="mt-2 text-sm font-semibold text-emerald-700">{processingMessage}</p></div><PencilSquareIcon className="h-5 w-5 text-amber-900" /></div>
      {receiptError && <p role="alert" className="mb-3 text-sm text-red-700">{receiptError}</p>}
      <div className="grid gap-3 sm:grid-cols-2">{[['merchant', 'Merchant'], ['date', 'Date'], ['subtotal', 'Subtotal'], ['gst', 'GST'], ['pst', 'PST (optional)'], ['total', 'Total'], ['invoiceNumber', 'Receipt number'], ['paymentMethod', 'Payment method']].map(([field, label]) => <label key={field} className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">{field === 'subtotal' && !draft.subtotal.trim() && calculateMissingSubtotal(draft.subtotal, draft.total, draft.gst, draft.pst) ? 'Subtotal (calculated)' : label}</span><input type={field === 'date' ? 'date' : ['subtotal', 'gst', 'pst', 'total'].includes(field) ? 'number' : 'text'} step={['subtotal', 'gst', 'pst', 'total'].includes(field) ? '0.01' : undefined} value={field === 'subtotal' ? draft.subtotal.trim() || calculateMissingSubtotal(draft.subtotal, draft.total, draft.gst, draft.pst) : draft[field as ExpenseDraftField]} onChange={(event) => updateDraft(field as ExpenseDraftField, event.target.value)} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none focus:border-amber-700" /></label>)}
        <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Category</span><select value={draft.category} onChange={(event) => updateDraft('category', event.target.value)} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none">{!draft.category && <option value="">Select category</option>}{CATEGORIES.map((category) => <option key={category}>{category}</option>)}</select></label>
        <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200 sm:col-span-2"><span className="mb-2 block text-sm font-semibold">Description</span><textarea value={draft.description} onChange={(event) => updateDraft('description', event.target.value)} rows={3} className="w-full rounded-2xl border border-stone-300 bg-white px-4 py-3 outline-none" /></label>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-3"><button type="button" disabled={isSavingExpense} onClick={cancelExpenseDraft} className="rounded-2xl bg-stone-200 px-4 py-3 text-sm font-semibold text-stone-800 disabled:cursor-not-allowed disabled:opacity-50">Cancel</button><button type="button" disabled={isSavingExpense} onClick={saveExpense} className="flex items-center gap-2 rounded-2xl bg-amber-900 px-4 py-3 text-sm font-semibold text-white disabled:cursor-wait disabled:opacity-60"><CheckCircleIcon className="h-5 w-5" /> {isSavingExpense ? 'Saving…' : 'Save Expense'}</button>{draft.attachmentName && <span className="text-xs text-stone-500">Attached: {draft.attachmentName}</span>}</div>
    </section>
  )

  const years = [...new Set(expenses.map((expense) => expense.date.slice(0, 4)).filter(Boolean))].sort().reverse()

  return (
    <>
      <section className="space-y-4">
      {!addExpensesExpanded
        ? <button type="button" aria-expanded={false} aria-controls="add-expenses-options" onClick={() => setAddExpensesExpanded(true)} className="h-16 w-full rounded-[28px] bg-amber-900 p-4 text-center text-2xl font-black uppercase tracking-wide text-white shadow-sm sm:h-20 sm:p-6">ADD EXPENSES</button>
        : <div className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 sm:p-6">
        <button type="button" aria-expanded={true} aria-controls="add-expenses-options" onClick={() => setAddExpensesExpanded(false)} className="grid w-full grid-cols-[1fr_auto_1fr] items-center rounded-2xl bg-amber-900 p-4 text-2xl font-black uppercase tracking-wide text-white"><span aria-hidden="true" /><span>ADD EXPENSES</span><span aria-hidden="true" className="justify-self-end text-3xl leading-none">−</span></button>
        <div id="add-expenses-options" className="mt-5">
          <div className="grid gap-3 md:grid-cols-3"><label aria-disabled={isScanning} className={captureButtonClass}><CameraIcon className="h-7 w-7 text-amber-900" /><span className="mt-2 text-sm font-bold">Take a Photo</span><input type="file" accept="image/*" capture="environment" disabled={isScanning} className="sr-only" onChange={(event) => event.target.files?.[0] && selectReceipt(event.target.files[0])} /></label><label aria-disabled={isScanning} className={captureButtonClass}><PhotoIcon className="h-7 w-7 text-amber-900" /><span className="mt-2 text-sm font-bold">Choose Photo</span><input type="file" accept="image/jpeg,image/png,image/heic,image/heif,.heic,.heif" disabled={isScanning} className="sr-only" onChange={(event) => event.target.files?.[0] && selectReceipt(event.target.files[0])} /></label><label aria-disabled={isScanning} className={captureButtonClass}><DocumentArrowUpIcon className="h-7 w-7 text-amber-900" /><span className="mt-2 text-sm font-bold">Upload Document</span><input type="file" accept="application/pdf,.pdf,image/jpeg,image/png,image/heic,image/heif,.heic,.heif" disabled={isScanning} className="sr-only" onChange={(event) => event.target.files?.[0] && selectReceipt(event.target.files[0])} /></label><button type="button" disabled={isScanning} onClick={startManualEntry} className={`${captureButtonClass} disabled:cursor-not-allowed disabled:opacity-50`}><PencilSquareIcon className="h-7 w-7 text-amber-900" /><span className="mt-2 text-sm font-bold">Enter Manually</span></button></div>
          {scan && <ScanStatus key={scan.previewUrl ?? scan.fileName} scan={scan} />}
          {receiptError && <div role="alert" className="mt-4 flex flex-wrap items-center gap-3 text-sm text-red-700"><p>{receiptError}</p>{retryFile && <button type="button" onClick={() => selectReceipt(retryFile)} className="rounded-xl bg-red-100 px-3 py-2 font-semibold text-red-800">Retry</button>}</div>}
        </div>
        </div>}

      <div className={`rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 sm:p-6 ${overviewExpanded ? '' : 'flex h-16 items-center py-3 sm:h-20 sm:py-4'}`}>
        <button type="button" aria-expanded={overviewExpanded} aria-controls="expense-overview-details" onClick={() => setOverviewExpanded((expanded) => !expanded)} className="relative flex w-full items-center justify-between gap-3 text-left">
          <span className="text-base font-semibold text-stone-900">Expense Overview</span>
          <span className="flex flex-wrap items-center justify-end gap-2"><span className="rounded-full bg-stone-100 px-3 py-1 text-xs font-bold text-stone-700">{filteredExpenses.length} of {expenses.length}</span><span aria-hidden="true" className="text-stone-500">{overviewExpanded ? '−' : '+'}</span></span>
        </button>
        {overviewExpanded && <div id="expense-overview-details" className="mt-4">
        <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Category</span><select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm outline-none"><option>All categories</option>{CATEGORIES.map((category) => <option key={category}>{category}</option>)}</select></label>
          <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Start date</span><input type="date" value={startDate} onChange={(event) => setStartDate(event.target.value)} className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm outline-none" /></label>
          <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">End date</span><input type="date" value={endDate} onChange={(event) => setEndDate(event.target.value)} className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm outline-none" /></label>
          <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Month</span><input type="month" value={monthFilter} onChange={(event) => setMonthFilter(event.target.value)} className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm outline-none" /></label>
          <label className="rounded-2xl bg-stone-50 p-3 ring-1 ring-stone-200"><span className="mb-2 block text-sm font-semibold">Year</span><select value={yearFilter} onChange={(event) => setYearFilter(event.target.value)} className="w-full rounded-xl border border-stone-300 bg-white px-3 py-2 text-sm outline-none"><option value="">All years</option>{years.map((year) => <option key={year}>{year}</option>)}</select></label>
          <button type="button" onClick={clearFilters} className="rounded-2xl bg-stone-200 px-4 py-3 text-sm font-semibold text-stone-800 sm:self-end">Clear all filters</button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200"><p className="text-xs font-semibold uppercase tracking-wide text-amber-900">Selected period total</p><p className="mt-1 text-xl font-black text-amber-950">{formatCents(filteredTotal)}</p></div>
        </div>
        <div className="mt-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-stone-900">Matching expenses ({filteredExpenses.length})</h3>
            <p className="text-sm font-bold text-amber-900">Total: {formatCents(filteredTotal)}</p>
          </div>
          {filteredExpenses.length === 0
            ? <p className="rounded-2xl bg-stone-50 p-5 text-sm text-stone-500">No expenses match the selected filters.</p>
            : <div className="space-y-3">{filteredExpenses.map((expense) => (
              <article key={expense.id} className="grid gap-4 rounded-2xl bg-white p-4 ring-1 ring-stone-200 sm:grid-cols-[minmax(0,1fr)_auto]">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h4 className="truncate font-semibold text-stone-900">{expense.merchant || 'Unnamed merchant'}</h4>
                      <p className="mt-1 text-sm text-stone-600">{dateLabel(expense.date)} <span className="mx-1">·</span> {canonicalCategory(expense.category)}</p>
                    </div>
                    <p className="text-lg font-black text-amber-900">{formatAmount(expense.total)}</p>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-stone-700">
                    <span>GST: {formatAmount(expense.gst)}</span>
                    <span>PST: {formatAmount(expense.pst)}</span>
                  </div>
                  {expandedExpenseIds.has(expense.id) && (
                    <div id={`expense-receipt-${expense.id}`} className="mt-3">
                      {expense.receiptPath
                        || expense.attachmentAvailable
                        || expense.attachmentData
                        || expense.attachmentName
                        || expense.attachmentType
                        ? <>
                      {expense.attachmentType?.startsWith('image/')
                        ? <ImageReceiptPreview expense={expense} />
                        : <FullSizeReceiptLink expense={expense} />}
                          </>
                        : <p className="text-xs text-stone-500">No receipt attached</p>}
                    </div>
                  )}
                </div>
                <div className="flex items-start gap-2 sm:justify-end">
                  <button
                    type="button"
                    aria-label={`${expandedExpenseIds.has(expense.id) ? 'Collapse' : 'Expand'} receipt for ${expense.merchant || 'unnamed merchant'}`}
                    aria-expanded={expandedExpenseIds.has(expense.id)}
                    aria-controls={`expense-receipt-${expense.id}`}
                    onClick={() => setExpandedExpenseIds((current) => {
                      const next = new Set(current)
                      if (next.has(expense.id)) next.delete(expense.id)
                      else next.add(expense.id)
                      return next
                    })}
                    className="flex h-9 w-9 items-center justify-center rounded-xl bg-stone-100 text-lg font-semibold text-stone-800 hover:bg-stone-200"
                  >
                    {expandedExpenseIds.has(expense.id) ? '−' : '+'}
                  </button>
                  <button type="button" onClick={() => startEditingExpense(expense)} className="rounded-xl bg-stone-100 px-3 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-200">Edit</button>
                  <button type="button" onClick={() => { setReceiptError(''); setDeleteExpenseId(expense.id) }} className="rounded-xl bg-red-50 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-100">Delete</button>
                </div>
              </article>
            ))}</div>}
        </div>
        </div>}
      </div>

      <div className="grid gap-4">
        <div className="space-y-4">
          <div className={`rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200 ${monthlySpendingExpanded ? '' : 'flex h-16 items-center sm:h-20'}`}>
            <button type="button" aria-expanded={monthlySpendingExpanded} aria-controls="monthly-spending-totals" onClick={() => setMonthlySpendingExpanded((expanded) => !expanded)} className="flex w-full items-center justify-between gap-3 text-left">
              <span className="text-base font-semibold text-stone-900">Monthly spending</span>
              <span aria-hidden="true" className="text-stone-500">{monthlySpendingExpanded ? '−' : '+'}</span>
            </button>
            {monthlySpendingExpanded && <div id="monthly-spending-totals" className="mt-3">{monthlyTotals.length === 0 ? <p className="text-sm text-stone-500">No monthly totals.</p> : <div className="space-y-2">{monthlyTotals.map(([month, total]) => <div key={month} className="flex items-center justify-between rounded-xl bg-stone-50 px-3 py-2"><span className="text-sm text-stone-700">{monthLabel(month)}</span><span className="font-bold text-amber-900">{formatCents(total)}</span></div>)}</div>}</div>}
          </div>
          <div className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-stone-200"><p className="mb-3 text-base font-semibold text-stone-900">Yearly spending</p>{yearlyTotals.length === 0 ? <p className="text-sm text-stone-500">No yearly totals.</p> : <div className="space-y-2">{yearlyTotals.map(([year, total]) => <div key={year} className="flex items-center justify-between rounded-xl bg-stone-50 px-3 py-2"><span className="text-sm text-stone-700">{year}</span><span className="font-bold text-amber-900">{formatCents(total)}</span></div>)}</div>}</div>
        </div>
      </div>
      <div className="mb-4 rounded-2xl bg-amber-50 p-4 ring-1 ring-amber-200">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div><p className="text-xs font-semibold uppercase tracking-wide text-amber-900">Quarterly tax summary</p><h3 className="mt-1 text-lg font-black text-amber-950">{selectedQuarter} {selectedQuarterYear}</h3></div>
          <div className="flex gap-2">
            <label className="text-sm font-semibold text-stone-700"><span className="sr-only">Quarter</span><select aria-label="Quarter" value={selectedQuarter} onChange={(event) => setSelectedQuarter(event.target.value)} className="rounded-xl border border-stone-300 bg-white px-3 py-2"><option value="Q1">Q1 (January–March)</option><option value="Q2">Q2 (April–June)</option><option value="Q3">Q3 (July–September)</option><option value="Q4">Q4 (October–December)</option></select></label>
            <label className="text-sm font-semibold text-stone-700"><span className="sr-only">Year</span><select aria-label="Year" value={selectedQuarterYear} onChange={(event) => setSelectedQuarterYear(event.target.value)} className="rounded-xl border border-stone-300 bg-white px-3 py-2">{quarterYears.map((year) => <option key={year}>{year}</option>)}</select></label>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-xl bg-white p-3"><p className="text-xs font-semibold text-stone-500">Total expenses</p><p className="mt-1 font-black text-stone-900">{formatCents(quarterTotal)}</p></div>
          <div className="rounded-xl bg-white p-3"><p className="text-xs font-semibold text-stone-500">Total GST</p><p className="mt-1 font-black text-stone-900">{formatCents(quarterGst)}</p></div>
          <div className="rounded-xl bg-white p-3"><p className="text-xs font-semibold text-stone-500">Total PST</p><p className="mt-1 font-black text-stone-900">{formatCents(quarterPst)}</p></div>
        </div>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead><tr className="text-xs text-stone-500"><th className="pb-2 pr-3 font-semibold">Category</th><th className="pb-2 pr-3 font-semibold">Expenses</th><th className="pb-2 pr-3 font-semibold">GST</th><th className="pb-2 font-semibold">PST</th></tr></thead>
            <tbody>{quarterCategories.map(({ category, count, total, gst, pst }) => <tr key={category} className="border-t border-amber-100"><th className="py-2 pr-3 font-semibold text-stone-800">{category}</th><td className="py-2 pr-3 text-stone-700">{formatCents(total)} <span className="text-xs text-stone-500">({count})</span></td><td className="py-2 pr-3 text-stone-700">{formatCents(gst)}</td><td className="py-2 text-stone-700">{formatCents(pst)}</td></tr>)}</tbody>
          </table>
        </div>
        {exportError && <p role="alert" className="mt-3 text-sm text-red-800">{exportError}</p>}
        {exportMessage && <p role="status" className="mt-3 text-sm font-semibold text-emerald-800">{exportMessage}</p>}
        <button type="button" onClick={() => void exportAccountantFiles()} disabled={isExporting} className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-amber-900 px-4 py-3 text-center text-sm font-bold text-white transition hover:bg-amber-950 disabled:cursor-wait disabled:opacity-70">
          <DocumentArrowUpIcon className="h-5 w-5" />
          {isExporting ? 'Preparing Accountant Export…' : 'Accountant Export / Download'}
        </button>
      </div>
      </section>
      {deleteExpenseId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/40 p-4" role="dialog" aria-modal="true" aria-label="Delete expense confirmation">
          <div className="w-full max-w-sm rounded-[24px] bg-white p-5 shadow-xl ring-1 ring-stone-200">
            <h2 className="text-lg font-black text-stone-900">Delete expense?</h2>
            <p className="mt-2 text-sm text-stone-600">Are you sure you want to permanently delete this expense?</p>
            {receiptError && <p role="alert" className="mt-3 text-sm text-red-700">{receiptError}</p>}
            <div className="mt-5 flex justify-end gap-3"><button type="button" onClick={() => setDeleteExpenseId(null)} className="rounded-xl bg-stone-200 px-4 py-2 text-sm font-semibold text-stone-800">Cancel</button><button type="button" onClick={confirmDelete} className="rounded-xl bg-red-700 px-4 py-2 text-sm font-semibold text-white">Delete</button></div>
          </div>
        </div>
      )}
    </>
  )
}

export default ExpenseTracker
