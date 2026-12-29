import type { MiddlewareHandler } from 'hono'
import type { Config } from '../config'
import type { AppEnv } from './helpers'
import { relativePath } from './helpers'

/**
 * Cross-origin support for the native iOS and Android apps.
 *
 * The apps bundle the web client and load it from the WebView's own origin, so every API call to a
 * self-hosted Waypoint server is cross-origin. Only these fixed app origins, plus any origins listed in
 * WAYPOINT_CORS_ORIGINS, get CORS headers. Web browsers on the server's own origin never send a matching
 * Origin, so cookie auth for web deployments is unaffected.
 *
 * Native requests authenticate with "Authorization: Bearer <token>", never with cookies, so
 * Access-Control-Allow-Credentials is deliberately not sent.
 */
export const NATIVE_APP_ORIGINS = ['capacitor://localhost', 'ionic://localhost', 'http://localhost', 'https://localhost']

const ALLOW_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS'
const DEFAULT_ALLOW_HEADERS = 'authorization, content-type, accept, x-waypoint-client, x-waypoint-auth, x-embed-token'

export function isAllowedCorsOrigin(origin: string | undefined, config: Pick<Config, 'corsOrigins'>): boolean {
  if (!origin) return false
  const normalized = origin.replace(/\/+$/, '')
  return NATIVE_APP_ORIGINS.includes(normalized) || config.corsOrigins.includes(normalized)
}

function isCorsPath(pathname: string, basePath: string): boolean {
  const rel = relativePath(pathname, basePath)
  return (
    rel === '/api' ||
    rel.startsWith('/api/') ||
    rel === '/files' ||
    rel.startsWith('/files/') ||
    rel === '/login' ||
    rel === '/logout' ||
    rel === '/healthz'
  )
}

export function corsMiddleware(config: Config): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const origin = c.req.header('origin')
    if (!isAllowedCorsOrigin(origin, config) || !isCorsPath(c.req.path, config.basePath)) {
      await next()
      return
    }
    const allowed = origin!.replace(/\/+$/, '')
    if (c.req.method === 'OPTIONS' && c.req.header('access-control-request-method')) {
      const requested = c.req.header('access-control-request-headers')
      c.header('access-control-allow-origin', allowed)
      c.header('access-control-allow-methods', ALLOW_METHODS)
      c.header('access-control-allow-headers', requested || DEFAULT_ALLOW_HEADERS)
      c.header('access-control-max-age', '600')
      c.header('vary', 'Origin', { append: true })
      return c.body(null, 204)
    }
    await next()
    c.res.headers.set('access-control-allow-origin', allowed)
    c.res.headers.append('vary', 'Origin')
    c.res.headers.set('access-control-expose-headers', 'content-disposition, content-length, content-type, retry-after, ratelimit-limit, ratelimit-remaining, ratelimit-reset')
  }
}
