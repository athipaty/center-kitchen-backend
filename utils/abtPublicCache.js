// Short-lived cache for the public, read-only ABT (อบต.แม่ใส) endpoints.
//
// The public site's home page fires ~20 GETs per visit, every one of which went to MongoDB
// and came back with no Cache-Control, so nothing could be reused by the browser or by
// Vercel's edge. This middleware:
//   1. answers repeat GETs from memory for TTL_MS (one Mongo round-trip per URL per TTL
//      instead of one per visitor), and
//   2. sends Cache-Control so the browser and the Vercel edge (which the site proxies public
//      GETs through) can reuse the response too.
//
// Only allow-listed list/read routes are cached. Anything with an Authorization header (the
// admin panel) or ?all=1 (admin lists) bypasses it entirely, and any successful write to the
// router clears the memory cache, so an edit shows up on the next request to this instance.
// The browser/edge copies can lag by up to EDGE_MAX_AGE seconds.

const TTL_MS = 30 * 1000
const EDGE_MAX_AGE = 60
const MAX_ENTRIES = 500

// Paths relative to the /api/abt mount. Detail routes that bump a view counter
// (/news/:id, /travel/:id, /products/:id), /visits and live stock are deliberately absent.
const CACHEABLE = [
  /^\/news$/, /^\/announcements$/, /^\/procurement$/, /^\/notices$/,
  /^\/egp-rss$/, /^\/egp-rss-national$/, /^\/egp-phayao$/,
  /^\/staff$/, /^\/travel$/, /^\/videos$/, /^\/products$/,
  /^\/settings$/, /^\/procurement-plans$/, /^\/oit$/, /^\/oit\/years$/,
  /^\/eservice-types$/, /^\/documents$/, /^\/pages$/, /^\/pages\/slug\/[^/]+$/,
  /^\/banners$/, /^\/facebook-page$/, /^\/facebook-posts$/,
]

const store = new Map() // url -> { at, body }

function clear() { store.clear() }

function abtPublicCache(req, res, next) {
  if (req.method !== 'GET') {
    // A write may change anything a cached list shows: drop everything once it succeeds.
    res.on('finish', () => { if (res.statusCode < 400) clear() })
    return next()
  }
  if (req.headers.authorization || req.query.all) return next()
  if (!CACHEABLE.some(re => re.test(req.path))) return next()

  const cacheHeader = `public, max-age=${EDGE_MAX_AGE}, s-maxage=${EDGE_MAX_AGE}, stale-while-revalidate=300`
  const key = req.originalUrl
  const hit = store.get(key)
  if (hit && Date.now() - hit.at < TTL_MS) {
    res.set('Cache-Control', cacheHeader)
    res.set('X-Abt-Cache', 'HIT')
    return res.type('application/json').send(hit.body)
  }

  const json = res.json.bind(res)
  res.json = (data) => {
    if (res.statusCode === 200) {
      const body = JSON.stringify(data)
      if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value)
      store.set(key, { at: Date.now(), body })
      res.set('Cache-Control', cacheHeader)
      res.set('X-Abt-Cache', 'MISS')
      return res.type('application/json').send(body)
    }
    return json(data)
  }
  next()
}

module.exports = { abtPublicCache, clearAbtPublicCache: clear }
