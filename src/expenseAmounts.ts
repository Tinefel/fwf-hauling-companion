export const amountInCents = (value: string) => {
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

export const isValidRequiredAmount = (value: string) => {
  const normalized = value.trim()
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(normalized)) return false
  const amount = Number(normalized)
  return Number.isFinite(amount) && Number.isSafeInteger(Math.round(amount * 100))
}

export const calculateMissingSubtotal = (subtotal: string, total: string, gst: string, pst: string) => {
  if (subtotal.trim() || !isValidRequiredAmount(total)) return ''
  if ((gst.trim() && !isValidRequiredAmount(gst)) || (pst.trim() && !isValidRequiredAmount(pst))) return ''

  const cents = amountInCents(total) - amountInCents(gst) - amountInCents(pst)
  return Number.isSafeInteger(cents) ? (cents / 100).toFixed(2) : ''
}
