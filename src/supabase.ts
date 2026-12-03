
import { createClient } from '@supabase/supabase-js'
import { createFetchWithTimeout } from './asyncTimeout'

const supabaseUrl = 'https://ltpmorusoslwdyhqpjwe.supabase.co'
const supabasePublishableKey = 'sb_publishable_n9nPdEW9fPcaM8JS7z0sVA_v1ey2sn2'
const SUPABASE_REQUEST_TIMEOUT_MS = 30_000

export const supabase = createClient(
  supabaseUrl,
  supabasePublishableKey,
  {
    global: { fetch: createFetchWithTimeout(SUPABASE_REQUEST_TIMEOUT_MS) },
  },
)

export const RECEIPTS_BUCKET = 'expense-receipts'

let anonymousSignInPromise: Promise<void> | null = null

export const ensureAnonymousSession = async () => {
  const { data, error } = await supabase.auth.getSession()
  if (error) throw error
  if (data.session?.access_token) return

  if (!anonymousSignInPromise) {
    anonymousSignInPromise = supabase.auth.signInAnonymously()
      .then(({ data: signInData, error: signInError }) => {
        if (signInError) throw signInError
        if (!signInData.session?.access_token) {
          throw new Error('Anonymous sign-in did not establish an authenticated Supabase session.')
        }
      })
      .finally(() => {
        anonymousSignInPromise = null
      })
  }
  await anonymousSignInPromise

  const { data: verifiedData, error: verificationError } = await supabase.auth.getSession()
  if (verificationError) throw verificationError
  if (!verifiedData.session?.access_token) {
    throw new Error('Could not verify an authenticated Supabase session. Expense synchronization was stopped.')
  }
}
    