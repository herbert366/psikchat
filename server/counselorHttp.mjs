// A trusted bootstrap may supply the curated reader; the HTTP caller cannot select files.
const localPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const localHosts = new Set(['127.0.0.1', 'localhost', '[::1]', 'psikchat.localhost'])
const maxRequestBytes = 24 * 1024

function reply(response, status, data, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  response.end(JSON.stringify(data))
}

export async function handleCounselorConsultation(request, response, url, consult) {
  if (typeof consult !== 'function') return reply(response, 404, { error: 'not_found' })
  if (!localPeers.has(request.socket.remoteAddress) || !localHosts.has(url.hostname)
      || request.headers['sec-fetch-site'] === 'cross-site'
      || (request.headers.origin !== undefined && request.headers.origin !== url.origin)) {
    return reply(response, 403, { error: 'local_origin_required' })
  }
  if (request.method !== 'POST') return reply(response, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply(response, 415, { error: 'json_required' })
  }

  const tooLarge = () => reply(response, 413, { error: 'request_too_large' }, { Connection: 'close' })
  if (Number(request.headers['content-length']) > maxRequestBytes) return tooLarge()

  let body
  try {
    const chunks = []
    let size = 0
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > maxRequestBytes) return tooLarge()
      chunks.push(chunk)
    }
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    return reply(response, 400, { error: 'invalid_json' })
  }
  if (!body || Array.isArray(body) || typeof body !== 'object'
      || Object.keys(body).some(key => key !== 'lensId' && key !== 'terms')
      || typeof body.lensId !== 'string' || !body.lensId.trim() || body.lensId.length > 160
      || !Array.isArray(body.terms) || body.terms.length > 32
      || body.terms.some(term => typeof term !== 'string' || !term.trim() || term.length > 128 || !term.isWellFormed())) {
    return reply(response, 400, { error: 'invalid_consultation' })
  }
  try {
    return reply(response, 200, await consult({ lensId: body.lensId, terms: body.terms }))
  } catch {
    return reply(response, 500, { error: 'consultation_failed' })
  }
}
