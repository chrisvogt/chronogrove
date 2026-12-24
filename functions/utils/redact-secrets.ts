const REDACTED = '[REDACTED]'

/** Query parameter names whose values must not appear in logs, APIs, or persisted errors. */
const SENSITIVE_QUERY_PARAM_NAMES = [
  'access_token',
  'api_key',
  'client_secret',
  'key',
  'oauth_token',
  'oauth_token_secret',
  'refresh_token',
  'token',
] as const

const sensitiveQueryParamPattern = new RegExp(
  String.raw`([?&](?:${SENSITIVE_QUERY_PARAM_NAMES.join('|')})=)([^&\s"']+)`,
  'gi',
)

/**
 * Replace secret values in URL query strings (e.g. got HTTPError messages) with a fixed placeholder.
 */
export const redactSecretsInText = (text: string): string => {
  if (text.length === 0) {
    return text
  }

  return text.replace(sensitiveQueryParamPattern, `$1${REDACTED}`)
}

const extractErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message
  }
  if (typeof error === 'string') {
    return error
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = error.message
    if (typeof message === 'string') {
      return message
    }
  }
  try {
    const serialized = JSON.stringify(error)
    // JSON.stringify returns undefined for undefined, functions, symbols, etc.
    return typeof serialized === 'string' ? serialized : 'Unknown error'
  } catch {
    return 'Unknown error'
  }
}

/** Normalize an unknown error to a string safe for logs, APIs, and Firestore job records. */
export const safeErrorMessageFromUnknown = (error: unknown): string =>
  redactSecretsInText(extractErrorMessage(error))

const MAX_RESPONSE_BODY_PREVIEW_LENGTH = 200

export type SafeErrorLogPayload = {
  message: string
  statusCode?: number
  responseBody?: string
}

type ErrorLikeRecord = {
  message?: unknown
  statusCode?: unknown
  response?: { statusCode?: unknown; body?: unknown }
}

/**
 * Build a sanitized error payload for logs. Keeps the message, the HTTP status code and a short
 * redacted response body preview, and never includes request options or URLs that can embed
 * query secrets (for example got HTTPError.options.url).
 */
export const safeErrorLogPayload = (error: unknown): SafeErrorLogPayload => {
  const record: ErrorLikeRecord =
    typeof error === 'object' && error !== null ? (error as ErrorLikeRecord) : {}
  let messageSource = 'Unknown error'
  if (typeof record.message === 'string' && record.message.length > 0) {
    messageSource = record.message
  } else if (typeof error === 'string' && error.length > 0) {
    messageSource = error
  }
  const payload: SafeErrorLogPayload = { message: redactSecretsInText(messageSource) }
  let statusCode: number | undefined
  if (typeof record.response?.statusCode === 'number') {
    statusCode = record.response.statusCode
  } else if (typeof record.statusCode === 'number') {
    statusCode = record.statusCode
  }
  if (statusCode !== undefined) {
    payload.statusCode = statusCode
  }
  const responseBody = record.response?.body
  if (typeof responseBody === 'string' && responseBody.length > 0) {
    const redactedBody = redactSecretsInText(responseBody)
    payload.responseBody =
      redactedBody.length > MAX_RESPONSE_BODY_PREVIEW_LENGTH
        ? `${redactedBody.slice(0, MAX_RESPONSE_BODY_PREVIEW_LENGTH)}...`
        : redactedBody
  }
  return payload
}
