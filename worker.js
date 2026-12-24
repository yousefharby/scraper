import { DurableObject } from 'cloudflare:workers'

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const cleanCode = v => (typeof v === 'string' ? v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20) : '')

async function same(a, b) {
  const h = s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  const [x, y] = (await Promise.all([h(a), h(b)])).map(v => new Uint8Array(v))
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    if (!['/api/search', '/api/code', '/api/admin'].includes(url.pathname)) return json({ error: 'not_found' }, 404)
    if (req.method !== 'POST') return json({ error: 'method' }, 405)
    // Only this site may spend the credits.
    if (req.headers.get('Origin') !== url.origin) return json({ error: 'origin' }, 403)

    let b
    try { b = await req.json() } catch { return json({ error: 'bad_request' }, 400) }
    if (!b || typeof b !== 'object') return json({ error: 'bad_request' }, 400)
    const quota = env.QUOTA.get(env.QUOTA.idFromName('all'))
    const codes = env.QUOTA.get(env.QUOTA.idFromName('codes'))
    const ip = req.headers.get('CF-Connecting-IP') || 'unknown'
    const perCode = Number(env.PER_CODE_PER_DAY) || 40

    if (url.pathname === '/api/admin') {
      if (!env.ADMIN_KEY || env.ADMIN_KEY.length < 8) return json({ error: 'setup' }, 503)
      if (await quota.tooManyWrong(ip)) return json({ error: 'locked' }, 429)
      if (typeof b.key !== 'string' || !(await same(b.key, env.ADMIN_KEY))) { await quota.wrong(ip); return json({ error: 'key' }, 401) }
      if (b.action === 'create') return json({ code: await codes.create(String(b.name ?? '').trim().slice(0, 60)), codes: await codes.all() })
      if (b.action === 'toggle') await codes.toggle(cleanCode(b.code))
      return json({ codes: await codes.all() })
    }

    // Every code is checked here, never in the page.
    const code = cleanCode(b.code)
    if (code || url.pathname === '/api/code') {
      if (await quota.tooManyWrong(ip)) return json({ error: 'locked' }, 429)
      if (!code || !(await codes.valid(code))) { await quota.wrong(ip); return json({ error: 'bad_code' }, 403) }
      if (url.pathname === '/api/code') return json({ ok: true, perDay: perCode })
    }

    if (!env.SERPER_API_KEY) return json({ error: 'setup' }, 503)
    const q = typeof b.q === 'string' ? b.q.trim().slice(0, 100) : ''
    // Visitors without a code get one fixed ring; wider rings need a code.
    const page = !code ? 1 : Number.isInteger(b.page) && b.page >= 1 && b.page <= 10 ? b.page : 0
    if (!q || !page) return json({ error: 'bad_request' }, 400)
    const zoom = code && Number.isInteger(b.zoom) && b.zoom >= 10 && b.zoom <= 18 ? b.zoom : 15
    const near = Number.isFinite(b.lat) && Number.isFinite(b.lng) && Math.abs(b.lat) <= 90 && Math.abs(b.lng) <= 180
    const area = typeof b.area === 'string' ? b.area.trim().slice(0, 100) : ''

    const over = code ? await codes.use(code, perCode) : await quota.take(ip, Number(env.FREE_PER_PERSON_PER_DAY) || 3, Number(env.FREE_TOTAL_PER_DAY) || 40)
    if (over) return json({ error: over }, 429)
    const giveBack = () => (code ? codes.unuse(code) : quota.giveBack(ip))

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
            if (!pts.length) return json({ places: [], free: !code, hidden: 0 })
            center = { lat: mid('latitude'), lng: mid('longitude') }
            await quota.savePlace(where, center)
          }
        }
      }
      if (center) res = await serper('/maps', { q, ll: `@${center.lat.toFixed(6)},${center.lng.toFixed(6)},${zoom}z`, gl: 'eg', hl: 'ar', page })
      if (res.ok) {
        const all = (await res.json()).places ?? []
        if (code) return json({ places: all, center })
        const flat = Math.cos(center.lat * Math.PI / 180)
        const far = p => (Number.isFinite(p.latitude) && Number.isFinite(p.longitude) ? Math.hypot(p.latitude - center.lat, (p.longitude - center.lng) * flat) : 999)
        const max = Number(env.FREE_RESULTS) || 10
        return json({ places: all.sort((x, y) => far(x) - far(y)).slice(0, max), center, free: true, hidden: Math.max(0, all.length - max) })
      }
      const text = await res.text()
      console.error('Serper', res.status, text.slice(0, 200))
      await giveBack()
      return json({ error: res.status === 401 || res.status === 403 || /credit/i.test(text) ? 'setup' : 'upstream' }, 502)
    } catch (e) {
      console.error('Search failed', String(e))
      await giveBack()
      return json({ error: 'upstream' }, 502)
    }
  },
}

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })

// One class, two separate stores: "all" holds daily counters, "codes" holds sold codes for good.
export class Quota extends DurableObject {
  // ---- "all": wiped every day
  async fresh() {
    const s = this.ctx.storage
    if ((await s.get('day')) !== today()) { await s.deleteAll(); await s.put('day', today()) }
    return s
  }
  async take(ip, perPerson, total) {
    const s = await this.fresh()
    const mine = (await s.get('ip:' + ip)) ?? 0, all = (await s.get('all')) ?? 0
    if (mine >= perPerson) return 'user_limit'
    if (all >= total) return 'day_limit'
    await s.put({ ['ip:' + ip]: mine + 1, all: all + 1 })
    return ''
  }
  async giveBack(ip) {
    const s = this.ctx.storage, mine = (await s.get('ip:' + ip)) ?? 0, all = (await s.get('all')) ?? 0
    await s.put({ ['ip:' + ip]: Math.max(0, mine - 1), all: Math.max(0, all - 1) })
  }
  async place(name) { return (await this.ctx.storage.get('geo:' + name)) ?? null }
  async savePlace(name, center) { await this.ctx.storage.put('geo:' + name, center) }
  async tooManyWrong(ip) { return ((await (await this.fresh()).get('bad:' + ip)) ?? 0) >= 15 }
  async wrong(ip) { const s = await this.fresh(); await s.put('bad:' + ip, ((await s.get('bad:' + ip)) ?? 0) + 1) }

  // ---- "codes": never wiped
  async create(name) {
    const r = crypto.getRandomValues(new Uint8Array(40)), limit = 256 - (256 % LETTERS.length)
    const code = 'YS' + [...r].filter(n => n < limit).slice(0, 8).map(n => LETTERS[n % LETTERS.length]).join('')
    await this.ctx.storage.put('code:' + code, { name, created: Date.now(), off: false, total: 0, day: '', used: 0, last: 0 })
    return code
  }
  async all() {
    const m = await this.ctx.storage.list({ prefix: 'code:' }), d = today()
    return [...m].map(([k, v]) => ({ ...v, code: k.slice(5), used: v.day === d ? v.used : 0 })).sort((a, b) => b.created - a.created)
  }
  async toggle(code) { const v = await this.ctx.storage.get('code:' + code); if (v) await this.ctx.storage.put('code:' + code, { ...v, off: !v.off }) }
  async valid(code) { const v = await this.ctx.storage.get('code:' + code); return !!v && !v.off }
  async use(code, cap) {
    const v = await this.ctx.storage.get('code:' + code)
    if (!v || v.off) return 'bad_code'
    const used = v.day === today() ? v.used : 0
    if (used >= cap) return 'code_limit'
    await this.ctx.storage.put('code:' + code, { ...v, day: today(), used: used + 1, total: v.total + 1, last: Date.now() })
    return ''
  }
  async unuse(code) { const v = await this.ctx.storage.get('code:' + code); if (v) await this.ctx.storage.put('code:' + code, { ...v, used: Math.max(0, v.used - 1), total: Math.max(0, v.total - 1) }) }
}
