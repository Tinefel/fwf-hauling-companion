export const withTimeout = async <T,>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
) => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

export const createFetchWithTimeout = (
  timeoutMs: number,
  fetchImplementation: typeof fetch = globalThis.fetch,
): typeof fetch => async (input, init) => {
  const controller = new AbortController()
  const originalSignal = init?.signal
  let didTimeout = false
  const timeoutId = setTimeout(() => {
    didTimeout = true
    controller.abort()
  }, timeoutMs)
  const abortWithOriginalSignal = () => controller.abort(originalSignal?.reason)
  if (originalSignal?.aborted) {
    abortWithOriginalSignal()
  } else {
    originalSignal?.addEventListener('abort', abortWithOriginalSignal, { once: true })
  }

  try {
    return await fetchImplementation(input, { ...init, signal: controller.signal })
  } catch (error) {
    if (didTimeout) {
      throw new Error(`Supabase request timed out after ${Math.ceil(timeoutMs / 1000)} seconds. Synchronization will retry automatically.`, { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timeoutId)
    originalSignal?.removeEventListener('abort', abortWithOriginalSignal)
  }
}
