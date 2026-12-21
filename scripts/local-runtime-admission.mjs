// Admission boundary for the owned local HTTP launcher, not a process controller.
// The caller must validate host/origin before invoking this gate.
export function createLocalRuntimeAdmission(handler) {
  if (typeof handler !== 'function') throw new TypeError('A request handler is required')
  let active = 0
  let hold = null
  let resolveIdle = null

  const status = () => ({ accepting: hold === null, active })
  const requireHold = lease => {
    if (!hold || lease !== hold.lease) throw new Error('Maintenance lease does not own admission')
    return hold
  }
  const request = async (req, res) => {
    if (hold) {
      res.writeHead(503, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'no-store','Connection':'close','Retry-After':'2'})
      res.end(JSON.stringify({error:'PsykChat em manutenção. Tente novamente.'}))
      return
    }
    active++
    let responseEnded = false
    const onEnd = () => {
      if (responseEnded) return
      responseEnded = true
      res.off('close', onEnd)
      res.off('finish', onEnd)
      resolveResponse()
    }
    let resolveResponse
    const responseDone = new Promise(resolve => { resolveResponse = resolve })
    res.once('close',onEnd)
    res.once('finish',onEnd)
    if (res.destroyed || res.writableFinished) onEnd()

    try {
      // Calling the listener directly rather than emit() keeps the promise:
      // a disconnected streaming request may still be writing to SQLite.
      await handler(req,res)
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500,{'Cache-Control':'no-store','Content-Type':'application/json; charset=utf-8'})
        res.end(JSON.stringify({error:'Falha na operação local.'}))
      } else if (!res.destroyed && !res.writableEnded) res.destroy()
    } finally {
      await responseDone
      if (!--active) {
        resolveIdle?.()
        resolveIdle = null
      }
    }
  }

  const freeze = () => {
    if (hold) throw new Error('Admission is already held')
    const lease = Symbol('PsykChat maintenance lease')
    const drained = active ? new Promise(resolve => { resolveIdle = resolve }) : Promise.resolve()
    hold = {lease,drained}
    return lease
  }
  return {request,status,freeze,
    waitForIdle(lease) {return requireHold(lease).drained},
    resume(lease) {
      requireHold(lease)
      if (active) throw new Error('Cannot release while operations are draining')
      hold = null
    },
  }
}
