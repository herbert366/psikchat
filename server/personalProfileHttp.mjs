import { PersonalProfileError, readPersonalProfile, updatePersonalProfile } from './personalProfile.mjs'
import { readPersonalProfileEvidence } from './personalProfileEvidence.mjs'

const route = '/api/personal-profile'
const loopbackPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const loopbackHosts = new Set(['127.0.0.1', '[::1]', 'localhost', 'psikchat.localhost'])
const maxBody = 48 * 1024

function send(response, status, body, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  })
  response.end(JSON.stringify(body))
}

function originOf(request, url) {
  if (!loopbackPeers.has(request.socket?.remoteAddress)) return null
  const forwardedFor = request.headers['x-forwarded-for']
  const forwardedHost = request.headers['x-forwarded-host']
  if (request.headers.forwarded !== undefined ||
      (forwardedHost !== undefined && forwardedHost !== request.headers.host) ||
      (forwardedFor !== undefined &&
        (typeof forwardedFor !== 'string' || !forwardedFor.split(',').every(p=>loopbackPeers.has(p.trim())))))
    return null
  // Exact Host and same-origin browser transport, comparable to the app's
  // existing private-memory and counselor readers. Do not trust forwarded headers.
  const host = request.headers.host
  if (typeof host !== 'string' || !/^(?:localhost|127\.0\.0\.1|\[::1\]|psikchat\.localhost)(?::[0-9]{1,5})?$/.test(host)) return null
  try {
    const local = new URL('http://' + host)
    if (!loopbackHosts.has(local.hostname) || url.origin !== local.origin ||
        !request.url?.startsWith('/') || request.url.startsWith('//')) return null
    const site = request.headers['sec-fetch-site']
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return null
    const origin = request.headers.origin
    if (origin !== undefined && origin !== local.origin) return null
    if (request.method === 'PATCH' && origin !== local.origin) return null
    return local.origin
  } catch {
    return null
  }
}

async function readChange(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new PersonalProfileError('json_required', 415)
  }
  if (Number(request.headers['content-length']) > maxBody) {
    throw new PersonalProfileError('request_too_large', 413)
  }
  const chunks = []
  let count = 0
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      count += chunk.length
      if (count > maxBody) throw new PersonalProfileError('request_too_large', 413)
      chunks.push(chunk)
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch (cause) {
    if (cause instanceof PersonalProfileError) throw cause
    throw new PersonalProfileError('invalid_json', 400)
  }
}

export function createPersonalProfileHttp({ dbPath, now, readWeeklyAudit } = {}) {
  return async function servePersonalProfile(request, response, parsedUrl) {
    let url
    try {
      url = parsedUrl ?? new URL(request.url ?? '/', 'http://' + (request.headers.host ?? 'localhost'))
    } catch {
      return send(response, 400, { code: 'invalid_request' })
    }
    if (url.pathname !== route) return send(response, 404, { code: 'not_found' })
    if (!originOf(request, url)) return send(response, 403, { code: 'local_origin_required' })
    if (!['GET','PATCH'].includes(request.method)) {
      return send(response, 405, { code: 'method_not_allowed' }, { Allow: 'GET, PATCH' })
    }
    const history = url.searchParams.getAll('history')
    const view = url.searchParams.getAll('view')
    if (history.length > 1 || view.length > 1 || (view.length && (view[0] !== 'evidence' || history.length)) ||
        [...url.searchParams.keys()].some(key => !['history','view'].includes(key)) ||
        (request.method === 'PATCH' && (history.length || view.length))) {
      return send(response, 400, { code: 'invalid_request' })
    }
    try {
      if (request.method === 'GET') {
        const result = view.length ? await readPersonalProfileEvidence({dbPath,readWeeklyAudit})
          : readPersonalProfile({ dbPath, historyAxis: history[0] })
        return send(response, 200, result)
      }
      const input = await readChange(request)
      const { axis } = updatePersonalProfile({ dbPath, input, now })
      return send(response, 200, { axis })
    } catch (error) {
      if (error instanceof PersonalProfileError) {
        return send(response, error.status, {
          code: error.code,
          ...(error.current ? { current: error.current } : {}),
        }, error.status === 413 ? { Connection: 'close' } : {})
      }
      if (error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 255)) {
        return send(response, 503, { code: 'profile_temporarily_busy' })
      }
      return send(response, 500, { code: 'profile_unavailable' })
    }
  }
}
