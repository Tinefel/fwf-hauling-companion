import { ensureAnonymousSession, RECEIPTS_BUCKET, supabase } from './supabase'
import { getThumbnailPath } from './receiptMediaPaths'

const CACHE_NAME = 'fwf-expense-receipt-thumbnails-v2'
const MAX_THUMBNAIL_EDGE = 256
const MAX_CONCURRENT_JOBS = 2
const thumbnailUrls = new Map<string, string>()
const pendingByKey = new Map<string, Promise<string>>()
const generationQueue: Array<() => void> = []
let activeGenerations = 0

export type ReceiptThumbnailSource = {
  expenseId: string
  receiptPath?: string | null
  attachmentData?: string
  thumbnailData?: string
  attachmentType: string
}

const fingerprint = (source: string) => {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x5bd1e995)
  }
  return `${source.length}-${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`
}

const runQueued = <T,>(job: () => Promise<T>) => new Promise<T>((resolve, reject) => {
  generationQueue.push(() => {
    activeGenerations += 1
    void job().then(resolve, reject).finally(() => {
      activeGenerations -= 1
      generationQueue.shift()?.()
    })
  })
  if (activeGenerations < MAX_CONCURRENT_JOBS) generationQueue.shift()?.()
})

const dataUrlToBlob = (dataUrl: string, fallbackType: string) => {
  const separator = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || separator < 0) throw new Error('Saved receipt data is invalid')
  const metadata = dataUrl.slice(5, separator)
  const mimeType = metadata.split(';')[0] || fallbackType || 'application/octet-stream'
  const content = dataUrl.slice(separator + 1)
  const binary = metadata.toLowerCase().includes(';base64') ? atob(content) : decodeURIComponent(content)
  const bytes = metadata.toLowerCase().includes(';base64')
    ? Uint8Array.from(binary, (character) => character.charCodeAt(0))
    : new TextEncoder().encode(binary)
  return new Blob([bytes], { type: mimeType })
}

const blobToDataUrl = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => typeof reader.result === 'string'
    ? resolve(reader.result)
    : reject(new Error('Could not read the generated receipt thumbnail'))
  reader.onerror = () => reject(reader.error ?? new Error('Could not read the generated receipt thumbnail'))
  reader.readAsDataURL(blob)
})

const createThumbnail = async (blob: Blob) => {
  let bitmap: ImageBitmap | null = null
  let sourceUrl: string | null = null
  let canvas: HTMLCanvasElement | null = null
  try {
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
        resizeWidth: MAX_THUMBNAIL_EDGE,
        resizeQuality: 'high',
      })
    } else {
      sourceUrl = URL.createObjectURL(blob)
      const image = new Image()
      image.decoding = 'async'
      image.src = sourceUrl
      await image.decode()
      const scale = Math.min(1, MAX_THUMBNAIL_EDGE / Math.max(image.naturalWidth, image.naturalHeight))
      canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Could not create a receipt thumbnail')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image, 0, 0, canvas.width, canvas.height)
    }

    if (bitmap) {
      const scale = Math.min(1, MAX_THUMBNAIL_EDGE / Math.max(bitmap.width, bitmap.height))
      canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Could not create a receipt thumbnail')
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    }

    if (!canvas) throw new Error('Could not create a receipt thumbnail')
    return await new Promise<Blob>((resolve, reject) => {
      canvas!.toBlob(
        (thumbnail) => thumbnail ? resolve(thumbnail) : reject(new Error('Could not encode a receipt thumbnail')),
        'image/jpeg',
        0.72,
      )
    })
  } finally {
    bitmap?.close()
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
    if (sourceUrl) URL.revokeObjectURL(sourceUrl)
  }
}

export const createReceiptThumbnailDataUrl = async (source: string, fallbackType: string) =>
  blobToDataUrl(await createThumbnail(dataUrlToBlob(source, fallbackType)))

export const createReceiptThumbnailDataUrlFromBlob = async (source: Blob) =>
  blobToDataUrl(await createThumbnail(source))

const isMissingObject = (error: unknown) => {
  if (typeof error !== 'object' || error === null) return false
  const storageError = error as { status?: number; statusCode?: string; code?: string }
  return storageError.status === 404
    || storageError.statusCode === '404'
    || storageError.code === 'NoSuchKey'
}

const isAlreadyUploaded = (error: unknown) => {
  if (typeof error !== 'object' || error === null) return false
  const storageError = error as { status?: number; statusCode?: string; code?: string }
  return storageError.status === 409
    || storageError.statusCode === '409'
    || storageError.code === 'ResourceAlreadyExists'
}

const explainStoragePermission = (
  error: unknown,
  operation: 'read' | 'create',
  asset = 'receipt thumbnail',
) => {
  if (typeof error !== 'object' || error === null) return error
  const storageError = error as { status?: number; statusCode?: string }
  if (storageError.status !== 401 && storageError.status !== 403 && storageError.statusCode !== '401' && storageError.statusCode !== '403') {
    return error
  }
  const permission = operation === 'read' ? 'SELECT' : 'INSERT'
  return new Error(
    `${asset} storage permission denied. The existing authenticated storage policy must allow ${permission} on the private ${RECEIPTS_BUCKET} bucket for this object path.`,
    { cause: error },
  )
}

const fetchThumbnailObject = async (thumbnailPath: string) => {
  const { data, error } = await supabase.storage.from(RECEIPTS_BUCKET).download(thumbnailPath)
  if (error) {
    if (isMissingObject(error)) return null
    throw explainStoragePermission(error, 'read')
  }
  return data
}

export const uploadReceiptThumbnailObject = async (thumbnailPath: string, thumbnail: Blob) => {
  const { error } = await supabase.storage.from(RECEIPTS_BUCKET).upload(thumbnailPath, thumbnail, {
    upsert: false,
    contentType: 'image/jpeg',
  })
  if (error && !isAlreadyUploaded(error)) throw explainStoragePermission(error, 'create')
}

const cacheThumbnail = async (cacheKey: string, blob: Blob) => {
  let cache: Cache | null = null
  try {
    if ('caches' in globalThis) cache = await caches.open(CACHE_NAME)
  } catch (error) {
    console.warn('Could not open the receipt thumbnail cache:', error)
  }
  if (cache) {
    const request = new Request(`${location.origin}/__fwf-receipt-thumbnail__/${encodeURIComponent(cacheKey)}`)
    try {
      await cache.put(request, new Response(blob, { headers: { 'content-type': 'image/jpeg' } }))
    } catch (error) {
      console.warn('Could not save the receipt thumbnail cache:', error)
    }
  }
}

const getCachedThumbnail = async (cacheKey: string) => {
  if (!('caches' in globalThis)) return null
  try {
    const cache = await caches.open(CACHE_NAME)
    const response = await cache.match(
      new Request(`${location.origin}/__fwf-receipt-thumbnail__/${encodeURIComponent(cacheKey)}`),
    )
    return response ? await response.blob() : null
  } catch (error) {
    console.warn('Could not read the receipt thumbnail cache:', error)
    return null
  }
}

const getOrCreateThumbnailBlob = async (source: ReceiptThumbnailSource) => {
  if (source.thumbnailData) return dataUrlToBlob(source.thumbnailData, 'image/jpeg')
  if (!source.attachmentType.startsWith('image/')) {
    throw new Error('This receipt type does not have an image thumbnail.')
  }

  if (source.receiptPath) {
    const thumbnailPath = getThumbnailPath(source.receiptPath)
    await ensureAnonymousSession()
    const existing = await fetchThumbnailObject(thumbnailPath)
    if (existing) return existing
  }

  throw new Error('Receipt thumbnail is unavailable. Open the full-size receipt instead.')
}

const loadThumbnailUrl = async (source: ReceiptThumbnailSource) => {
  const cacheKey = source.receiptPath
    ? getThumbnailPath(source.receiptPath)
    : `${source.expenseId}/${fingerprint(source.thumbnailData || source.attachmentData || '')}`
  const memoryCached = thumbnailUrls.get(cacheKey)
  if (memoryCached) return memoryCached

  const cachedBlob = await getCachedThumbnail(cacheKey)
  if (cachedBlob) {
    const url = URL.createObjectURL(cachedBlob)
    thumbnailUrls.set(cacheKey, url)
    return url
  }

  const thumbnail = await getOrCreateThumbnailBlob(source)
  await cacheThumbnail(cacheKey, thumbnail)
  const url = URL.createObjectURL(thumbnail)
  thumbnailUrls.set(cacheKey, url)
  return url
}

export const loadReceiptThumbnail = (source: ReceiptThumbnailSource) => {
  const cacheKey = source.receiptPath
    ? getThumbnailPath(source.receiptPath)
    : `${source.expenseId}/${fingerprint(source.thumbnailData || source.attachmentData || '')}`
  const existing = pendingByKey.get(cacheKey)
  if (existing) return existing

  const promise = runQueued(() => loadThumbnailUrl(source))
  pendingByKey.set(cacheKey, promise)
  void promise.then(
    () => {
      if (pendingByKey.get(cacheKey) === promise) pendingByKey.delete(cacheKey)
    },
    () => {
      if (pendingByKey.get(cacheKey) === promise) pendingByKey.delete(cacheKey)
    },
  )
  return promise
}

export const loadFullSizeReceipt = async (source: Pick<ReceiptThumbnailSource, 'attachmentData' | 'attachmentType' | 'receiptPath'>) => {
  if (!source.receiptPath) {
    if (source.attachmentData) return dataUrlToBlob(source.attachmentData, source.attachmentType)
    throw new Error('The original receipt is not available.')
  }
  await ensureAnonymousSession()
  const { data, error } = await supabase.storage.from(RECEIPTS_BUCKET).download(source.receiptPath)
  if (!error) return data
  const status = typeof error === 'object' && error !== null
    ? (error as { status?: number }).status
    : undefined
  if (source.attachmentData && status !== 401 && status !== 403) {
    return dataUrlToBlob(source.attachmentData, source.attachmentType)
  }
  throw explainStoragePermission(error, 'read', 'Original receipt')
}

