export const getReceiptPath = (expenseId: string) => `${expenseId}/receipt`

export const getReplacementReceiptPath = (expenseId: string) =>
  `${expenseId}/receipts/${crypto.randomUUID()}`

export const getThumbnailPath = (receiptPath: string) => {
  const replacement = /^(.*)\/receipts\/([^/]+)$/.exec(receiptPath)
  return replacement ? `${replacement[1]}/thumbnails/${replacement[2]}.jpg` : `${receiptPath.slice(0, receiptPath.lastIndexOf('/') + 1)}thumbnail.jpg`
}
