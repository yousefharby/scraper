import { DurableObject } from 'cloudflare:workers'

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (url.pathname !== '/api/search') return json({ error: 'not_found' }, 404)
    if (req.method !== 'POST') return json({ error: 'method' }, 405)
    // Only this site may spend the credits.
    if (req.headers.get('Origin') !== url.origin) return json({ error: 'origin' }, 403)
    if (!env.SERPER_API_KEY) return json({ error: 'setup' }, 503)

    let b
    try { b = await req.json() } catch { return json({ error: 'bad_request' }, 400) }
    const q = typeof b?.q === 'string' ? b.q.trim().slice(0, 100) : ''
    const page = Number.isInteger(b?.page) && b.page >= 1 && b.page <= 10 ? b.page : 0
    if (!q || !page) return json({ error: 'bad_request' }, 400)
    const zoom = Number.isInteger(b.zoom) && b.zoom >= 10 && b.zoom <= 18 ? b.zoom : 15
    const near = Number.isFinite(b.lat) && Number.isFinite(b.lng) && Math.abs(b.lat) <= 90 && Math.abs(b.lng) <= 180
    const area = typeof b.area === 'string' ? b.area.trim().slice(0, 100) : ''
    const at = (lat, lng) => ({ q, ll: `@${lat.toFixed(6)},${lng.toFixed(6)},${zoom}z`, gl: 'eg', hl: 'ar', page })

    const quota = env.QUOTA.get(env.QUOTA.idFromName('all'))
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown'
    const over = await quota.take(ip, Number(env.PER_PERSON_PER_DAY) || 15, Number(env.TOTAL_PER_DAY) || 60)
    if (over) return json({ error: over }, 429)

    const serper = (path, body) => fetch((env.SERPER_URL || 'https://google.serper.dev') + path, {
      method: 'POST',
      headers: { 'X-API-KEY': env.SERPER_API_KEY.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })
    try {
      let center = near ? { lat: b.lat, lng: b.lng } : null, res
      if (!center) {
        // Turn a typed area into a point, so results come sorted by distance and with photos.
        const where = area || 'Cairo, Egypt'
        center = await quota.place(where)
        if (!center) {
          res = await serper('/places', { q: where, gl: 'eg', hl: 'ar' })
          if (res.ok) {
            const pts = ((await res.json()).places ?? []).filter(p => Number.isFinite(p.latitude) && Number.isFinite(p.longitude))
            const mid = k => pts.map(p => p[k]).sort((x, y) => x - y)[pts.length >> 1]
            if (!pts.length) return json({ places: [] })
            center = { lat: mid('latitude'), lng: mid('longitude') }
            await quota.savePlace(where, center)
          }
        }
      }
      if (center) res = await serper('/maps', at(center.lat, center.lng))
      if (res.ok) return json({ places: (await res.json()).places ?? [], center })
      const text = await res.text()
      console.error('Serper', res.status, text.slice(0, 200))
      await quota.giveBack(ip)
      return json({ error: res.status === 401 || res.status === 403 || /credit/i.test(text) ? 'setup' : 'upstream' }, 502)
    } catch (e) {
      console.error('Search failed', String(e))
      await quota.giveBack(ip)
      return json({ error: 'upstream' }, 502)
    }
  },
}

// Counts searches per visitor and in total. Everything is wiped when the day changes.
export class Quota extends DurableObject {
  async take(ip, perPerson, total) {
    const s = this.ctx.storage
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })
    if ((await s.get('day')) !== today) { await s.deleteAll(); await s.put('day', today) }
    const mine = (await s.get('ip:' + ip)) ?? 0, all = (await s.get('all')) ?? 0
    if (mine >= perPerson) return 'user_limit'
    if (all >= total) return 'day_limit'
    await s.put({ ['ip:' + ip]: mine + 1, all: all + 1 })
    return ''
  }
  async place(name) { return (await this.ctx.storage.get('geo:' + name)) ?? null }
  async savePlace(name, center) { await this.ctx.storage.put('geo:' + name, center) }
  async giveBack(ip) {
    const s = this.ctx.storage, mine = (await s.get('ip:' + ip)) ?? 0, all = (await s.get('all')) ?? 0
    await s.put({ ['ip:' + ip]: Math.max(0, mine - 1), all: Math.max(0, all - 1) })
  }
}
