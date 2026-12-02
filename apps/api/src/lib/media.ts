import type { CoverContentType } from '@nampu/types'
import { LIMITS } from '@nampu/types'
import type { Context } from 'hono'
import type { AppEnv } from '../context'
import { ApiError } from './errors'
import { newId } from './util'

const IMAGE_EXT: Record<CoverContentType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Validates an image upload (LIMITS.cover) and streams it into R2 under `prefix/`. Returns the key. */
export async function putImage(c: Context<AppEnv>, prefix: string) {
  const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase() as CoverContentType
  const ext = IMAGE_EXT[type]
  if (!ext) throw new ApiError(415, 'unsupported_media_type', `image must be one of ${LIMITS.cover.types.join(', ')}`)
  const length = Number(c.req.header('content-length'))
  if (!Number.isSafeInteger(length) || length <= 0) throw new ApiError(411, 'bad_request', 'Content-Length is required')
  if (length > LIMITS.cover.maxBytes) throw new ApiError(413, 'payload_too_large', `image must be ≤ ${LIMITS.cover.maxBytes} bytes`)
  if (!c.req.raw.body) throw new ApiError(400, 'bad_request', 'empty body')
  const key = `${prefix}/${newId(12)}.${ext}`
  // Raw body streamed straight into R2 (no buffering, negligible CPU).
  await c.env.MEDIA.put(key, c.req.raw.body, {
    httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' },
  })
  return key
}
