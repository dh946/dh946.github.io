const http = require('node:http')
const https = require('node:https')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const yaml = require('js-yaml')

const ROOT = path.resolve(__dirname, '..')
const SOURCE_DIR = path.join(ROOT, 'source')
const ALBUMS_FILE = path.join(SOURCE_DIR, '_data', 'albums.yml')
const MUSIC_FILE = path.join(SOURCE_DIR, '_data', 'music.yml')
const MOMENTS_FILE = path.join(SOURCE_DIR, '_data', 'moments.yml')
const SITE_DATA_FILE = path.join(SOURCE_DIR, '_data', 'site.yml')
const POSTS_DIR = path.join(SOURCE_DIR, '_posts')
const DRAFTS_DIR = path.join(SOURCE_DIR, '_drafts')
const HEXO_CONFIG_FILE = path.join(ROOT, '_config.yml')
const BUTTERFLY_CONFIG_FILE = path.join(ROOT, '_config.butterfly.yml')
const OSS_CONFIG_FILE = path.join(ROOT, '.env.oss.json')
const HTML_FILE = path.join(__dirname, 'media-studio.html')

const HOST = '127.0.0.1'
const PORT = Number(process.env.STUDIO_PORT || 4100)
const PREVIEW_PORT = Number(process.env.PREVIEW_PORT || 4000)
const MAX_UPLOAD_BYTES = 120 * 1024 * 1024 // 120 MB

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac'
}

function isLocalOrHttps(value) {
  return typeof value === 'string' && (/^\/(?!\/)/.test(value) || /^https:\/\//i.test(value))
}

function readYamlSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback
  const raw = fs.readFileSync(filePath, 'utf8').trim()
  if (!raw) return fallback
  const parsed = yaml.load(raw)
  return parsed == null ? fallback : parsed
}

function writeYamlSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const dumped = yaml.dump(data, {
    lineWidth: -1,
    noRefs: true,
    quotingType: '"',
    forceQuotes: false
  })
  fs.writeFileSync(filePath, dumped, 'utf8')
}

function readOssConfig() {
  if (!fs.existsSync(OSS_CONFIG_FILE)) {
    return {
      region: '',
      bucket: '',
      accessKeyId: '',
      accessKeySecret: '',
      customDomain: '',
      prefix: 'blog'
    }
  }
  try {
    const data = JSON.parse(fs.readFileSync(OSS_CONFIG_FILE, 'utf8'))
    return {
      region: String(data.region || '').trim(),
      bucket: String(data.bucket || '').trim(),
      accessKeyId: String(data.accessKeyId || '').trim(),
      accessKeySecret: String(data.accessKeySecret || '').trim(),
      customDomain: String(data.customDomain || '').trim(),
      prefix: String(data.prefix ?? 'blog').trim()
    }
  } catch {
    return {
      region: '',
      bucket: '',
      accessKeyId: '',
      accessKeySecret: '',
      customDomain: '',
      prefix: 'blog'
    }
  }
}

function writeOssConfig(next) {
  const prev = readOssConfig()
  const merged = {
    region: String(next.region ?? prev.region).trim(),
    bucket: String(next.bucket ?? prev.bucket).trim(),
    accessKeyId: String(next.accessKeyId ?? prev.accessKeyId).trim(),
    accessKeySecret: next.accessKeySecret && String(next.accessKeySecret).trim()
      ? String(next.accessKeySecret).trim()
      : prev.accessKeySecret,
    customDomain: String(next.customDomain ?? prev.customDomain).trim(),
    prefix: String(next.prefix ?? prev.prefix ?? 'blog').trim().replace(/^\/+|\/+$/g, '')
  }
  fs.writeFileSync(OSS_CONFIG_FILE, JSON.stringify(merged, null, 2) + '\n', 'utf8')
  return merged
}

function sanitizeConfigForClient(cfg) {
  return {
    region: cfg.region,
    bucket: cfg.bucket,
    accessKeyId: cfg.accessKeyId,
    hasSecret: Boolean(cfg.accessKeySecret),
    customDomain: cfg.customDomain,
    prefix: cfg.prefix || 'blog',
    configured: Boolean(cfg.region && cfg.bucket && cfg.accessKeyId && cfg.accessKeySecret)
  }
}

function normalizeEndpoint(regionInput) {
  let clean = String(regionInput || '').trim()
  clean = clean.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!clean) throw new Error('请先填写阿里云 OSS 的 Region / Endpoint')
  if (!clean.includes('.')) {
    if (!clean.startsWith('oss-')) clean = `oss-${clean}`
    clean = `${clean}.aliyuncs.com`
  }
  return clean
}

function buildPublicUrl(cfg, endpointHost, objectKey) {
  const encodedPath = objectKey.split('/').map(encodeURIComponent).join('/')
  if (cfg.customDomain) {
    let base = cfg.customDomain.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(base)) base = `https://${base}`
    return `${base}/${encodedPath}`
  }
  return `https://${cfg.bucket}.${endpointHost}/${encodedPath}`
}

const STRONG_CACHE_CONTROL = 'public, max-age=31536000, immutable'

function signOssV1({ method, contentType = '', dateGMT, bucket, objectKey = '', ossHeaders = {}, accessKeyId, accessKeySecret }) {
  const resource = objectKey ? `/${bucket}/${objectKey}` : `/${bucket}/`
  const canonEntries = Object.entries(ossHeaders || {})
    .map(([k, v]) => [k.toLowerCase().trim(), String(v).trim()])
    .filter(([k]) => k.startsWith('x-oss-'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const canonOss = canonEntries.length
    ? canonEntries.map(([k, v]) => `${k}:${v}\n`).join('')
    : ''
  const stringToSign = `${method}\n\n${contentType}\n${dateGMT}\n${canonOss}${resource}`
  const signature = crypto
    .createHmac('sha1', accessKeySecret)
    .update(stringToSign, 'utf8')
    .digest('base64')
  return `OSS ${accessKeyId}:${signature}`
}

function ossRequest({ method, cfg, objectKey = '', query = '', body = null, contentType = '', ossHeaders = {}, extraHeaders = {} }) {
  return new Promise((resolve, reject) => {
    if (!cfg.bucket || !cfg.accessKeyId || !cfg.accessKeySecret) {
      return reject(new Error('阿里云 OSS 配置不完整，请先填写 Bucket、Region、AccessKeyId 和 AccessKeySecret'))
    }
    const endpointHost = normalizeEndpoint(cfg.region)
    const host = `${cfg.bucket}.${endpointHost}`
    const dateGMT = new Date().toUTCString()
    const auth = signOssV1({
      method,
      contentType,
      dateGMT,
      bucket: cfg.bucket,
      objectKey,
      ossHeaders,
      accessKeyId: cfg.accessKeyId,
      accessKeySecret: cfg.accessKeySecret
    })
    const urlPath = objectKey
      ? '/' + objectKey.split('/').map(encodeURIComponent).join('/') + (query ? `?${query}` : '')
      : '/' + (query ? `?${query}` : '')

    const headers = {
      Host: host,
      Date: dateGMT,
      Authorization: auth,
      ...extraHeaders,
      ...ossHeaders
    }
    if (contentType) headers['Content-Type'] = contentType
    if (body) headers['Content-Length'] = body.length

    const req = https.request(
      {
        hostname: host,
        port: 443,
        path: urlPath,
        method,
        headers,
        timeout: 60000
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, text, endpointHost })
          } else {
            const msgMatch = text.match(/<Message>([^<]+)<\/Message>/)
            const codeMatch = text.match(/<Code>([^<]+)<\/Code>/)
            const detail = codeMatch && msgMatch
              ? `${codeMatch[1]}: ${msgMatch[1]}`
              : `HTTP ${res.statusCode} ${res.statusMessage || ''}`
            reject(new Error(`阿里云 OSS 返回错误：${detail}`))
          }
        })
      }
    )

    req.on('timeout', () => {
      req.destroy(new Error('连接阿里云 OSS 超时，请检查网络或 Region 配置'))
    })
    req.on('error', (err) => {
      reject(new Error(`无法连接阿里云 OSS：${err.message}`))
    })
    if (body) req.write(body)
    req.end()
  })
}

function generateObjectKey(prefix, kind, originalName) {
  const now = new Date()
  const yyyy = String(now.getFullYear())
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const ext = (path.extname(originalName || '').toLowerCase().replace(/[^a-z0-9.]/g, '')) || ''
  const rand = crypto.randomBytes(4).toString('hex')
  const folderMap = {
    music: 'music',
    cover: 'covers',
    post: 'posts',
    moment: 'moments',
    site: 'site',
    album: 'albums'
  }
  const folder = folderMap[kind] || 'albums'
  const cleanPrefix = String(prefix || 'blog').replace(/^\/+|\/+$/g, '')
  const parts = [cleanPrefix, folder, yyyy, mm, `${yyyy}${mm}${dd}-${Date.now()}-${rand}${ext}`].filter(Boolean)
  return parts.join('/')
}

function normalizeDateString(value) {
  if (!value) return new Date().toISOString().slice(0, 10)
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10)
  }
  const str = String(value).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str
  const parsed = new Date(str)
  if (Number.isNaN(parsed.getTime())) return str
  return parsed.toISOString().slice(0, 10)
}

function readAlbums() {
  const list = readYamlSafe(ALBUMS_FILE, [])
  if (!Array.isArray(list)) return []
  return list.map((item) => ({
    title: String(item.title || ''),
    slug: String(item.slug || ''),
    date: normalizeDateString(item.date),
    description: String(item.description || ''),
    cover: String(item.cover || ''),
    photos: Array.isArray(item.photos) ? item.photos.map(String) : []
  }))
}

function validateAndSaveAlbums(albums) {
  if (!Array.isArray(albums)) throw new Error('相册数据必须是数组')
  const slugs = new Set()
  const cleaned = albums.map((album, idx) => {
    const title = String(album.title || '').trim()
    const slug = String(album.slug || '').trim().toLowerCase()
    const date = normalizeDateString(album.date)
    const description = String(album.description || '').trim()
    const photos = Array.isArray(album.photos)
      ? album.photos.map((p) => String(p || '').trim()).filter(Boolean)
      : []

    if (!title) throw new Error(`第 ${idx + 1} 个相册缺少标题`)
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      throw new Error(`相册「${title}」的页面地址 (slug) 只能包含小写字母、数字和连字符`)
    }
    if (slugs.has(slug)) throw new Error(`相册页面地址 (slug) 重复：${slug}`)
    slugs.add(slug)

    if (Number.isNaN(new Date(date).getTime())) {
      throw new Error(`相册「${title}」的日期格式无效`)
    }
    if (photos.length === 0 || photos.length > 24) {
      throw new Error(`相册「${title}」需要包含 1 到 24 张照片（当前 ${photos.length} 张）`)
    }
    if (photos.some((p) => !isLocalOrHttps(p))) {
      throw new Error(`相册「${title}」中存在无效照片路径（须以 / 或 https:// 开头）`)
    }

    const cover = String(album.cover || '').trim() || photos[0]
    if (!isLocalOrHttps(cover)) {
      throw new Error(`相册「${title}」的封面路径无效（须以 / 或 https:// 开头）`)
    }

    const entry = { title, slug, date }
    if (description) entry.description = description
    entry.cover = cover
    entry.photos = photos
    return entry
  })

  writeYamlSafe(ALBUMS_FILE, cleaned)
  return cleaned
}

function readMusic() {
  const raw = readYamlSafe(MUSIC_FILE, {})
  const data = raw && typeof raw === 'object' ? raw : {}
  const tracks = Array.isArray(data.tracks)
    ? data.tracks.map((t) => ({
        title: String(t.title || ''),
        artist: String(t.artist || ''),
        playlist: String(t.playlist || ''),
        file: String(t.file || ''),
        cover: String(t.cover || ''),
        lrc: String(t.lrc || '')
      }))
    : []
  return {
    enabled: data.enabled !== false,
    autoplay: data.autoplay === true,
    loop: ['all', 'one', 'none'].includes(data.loop) ? data.loop : 'all',
    tracks
  }
}

function validateAndSaveMusic(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('音乐配置格式无效')
  const tracksInput = Array.isArray(payload.tracks) ? payload.tracks : []
  const loop = ['all', 'one', 'none'].includes(payload.loop) ? payload.loop : 'all'
  const tracks = tracksInput.map((track, idx) => {
    const title = String(track.title || '').trim()
    const artist = String(track.artist || '').trim()
    const playlist = String(track.playlist || '').trim()
    const file = String(track.file || '').trim()
    const cover = String(track.cover || '').trim()
    const lrc = String(track.lrc || '').trim()
    if (!title) throw new Error(`第 ${idx + 1} 首曲目缺少名称`)
    if (!isLocalOrHttps(file)) throw new Error(`曲目「${title}」的音频地址须以 / 或 https:// 开头`)
    if (cover && !isLocalOrHttps(cover)) throw new Error(`曲目「${title}」的封面地址须以 / 或 https:// 开头`)
    const item = { title }
    if (artist) item.artist = artist
    if (playlist) item.playlist = playlist
    item.file = file
    if (cover) item.cover = cover
    if (lrc) item.lrc = lrc
    return item
  })

  const cleaned = {
    enabled: payload.enabled !== false,
    autoplay: payload.autoplay === true,
    loop,
    tracks
  }
  writeYamlSafe(MUSIC_FILE, cleaned)
  return cleaned
}

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        req.destroy()
        reject(new Error(`文件体积超过限制（最大 ${Math.round(maxBytes / 1024 / 1024)} MB）`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const buf = await readBodyBuffer(req, 5 * 1024 * 1024)
  if (!buf.length) return {}
  return JSON.parse(buf.toString('utf8'))
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function serveStaticFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
    return
  }
  const ext = path.extname(filePath).toLowerCase()
  const mime = MIME_TYPES[ext] || 'application/octet-stream'
  res.writeHead(200, { 'Content-Type': mime })
  fs.createReadStream(filePath).pipe(res)
}

function runNpmBuildAndCheck() {
  return new Promise((resolve) => {
    const hexoBin = path.join(ROOT, 'node_modules', 'hexo-cli', 'bin', 'hexo')
    const checkScript = path.join(ROOT, 'tools', 'check-site.cjs')
    execFile(process.execPath, [hexoBin, 'generate'], { cwd: ROOT, timeout: 120000 }, (err1, stdout1, stderr1) => {
      if (err1) {
        return resolve({
          ok: false,
          step: 'build',
          output: (stdout1 + '\n' + stderr1 + '\n' + err1.message).trim()
        })
      }
      execFile(process.execPath, [checkScript], { cwd: ROOT, timeout: 60000 }, (err2, stdout2, stderr2) => {
        if (err2) {
          return resolve({
            ok: false,
            step: 'check',
            output: (stdout2 + '\n' + stderr2 + '\n' + err2.message).trim()
          })
        }
        resolve({
          ok: true,
          step: 'done',
          output: (stdout1 + '\n' + stdout2).trim() || '构建与校验全部通过'
        })
      })
    })
  })
}

function formatLocalIsoDateTime(value) {
  const d = value ? new Date(value) : new Date()
  if (Number.isNaN(d.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d)
  const get = (t) => parts.find((p) => p.type === t)?.value || '00'
  const hh = get('hour') === '24' ? '00' : get('hour')
  return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}:${get('second')}+08:00`
}

function formatHexoDateTime(value) {
  const iso = formatLocalIsoDateTime(value)
  if (!iso) return ''
  return iso.slice(0, 19).replace('T', ' ')
}

function readMoments() {
  const list = readYamlSafe(MOMENTS_FILE, [])
  if (!Array.isArray(list)) return []
  return list
    .map((item) => {
      const images = Array.isArray(item.images)
        ? item.images.map((img) => ({
            url: String((img && img.url) || ''),
            alt: String((img && img.alt) || '')
          })).filter((img) => img.url)
        : (item.image ? [{ url: String(item.image), alt: String(item.alt || '') }] : [])
      const tags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean) : []
      return {
        date: formatLocalIsoDateTime(item.date) || String(item.date || ''),
        text: String(item.text || '').trim(),
        images,
        tags
      }
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date))
}

function validateAndSaveMoments(moments) {
  if (!Array.isArray(moments)) throw new Error('动态数据必须是数组')
  const cleaned = moments.map((entry, idx) => {
    const text = String(entry.text || '').trim()
    if (!text) throw new Error(`第 ${idx + 1} 条动态内容不能为空`)
    const isoDate = formatLocalIsoDateTime(entry.date || new Date())
    if (!isoDate) throw new Error(`第 ${idx + 1} 条动态的日期格式无效`)
    const rawImages = Array.isArray(entry.images) ? entry.images : []
    if (rawImages.length > 9) throw new Error(`第 ${idx + 1} 条动态最多支持 9 张配图`)
    const images = rawImages
      .map((img) => ({
        url: String((img && img.url) || '').trim(),
        alt: String((img && img.alt) || '').trim()
      }))
      .filter((img) => img.url)
    for (const img of images) {
      if (!/^(\/(?!\/)|https?:\/\/)/i.test(img.url)) {
        throw new Error(`第 ${idx + 1} 条动态存在无效图片地址：${img.url}`)
      }
    }
    const tags = Array.isArray(entry.tags)
      ? entry.tags.map((t) => String(t).trim()).filter(Boolean)
      : []

    const item = { date: isoDate, text }
    if (images.length) {
      item.images = images.map((img) => (img.alt ? { url: img.url, alt: img.alt } : { url: img.url }))
    }
    if (tags.length) item.tags = tags
    return item
  }).sort((a, b) => new Date(b.date) - new Date(a.date))

  writeYamlSafe(MOMENTS_FILE, cleaned)
  return readMoments()
}

function parseMarkdownPost(raw) {
  const normalized = raw.replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!match) return { frontmatter: {}, body: normalized.trim() }
  const fm = yaml.load(match[1]) || {}
  return { frontmatter: typeof fm === 'object' ? fm : {}, body: match[2].replace(/^\n+/, '') }
}

function toStringList(val) {
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean)
  if (typeof val === 'string' && val.trim()) {
    return val.split(/[,，]/).map((v) => v.trim()).filter(Boolean)
  }
  return []
}

function dirForScope(scope) {
  return scope === 'drafts' ? DRAFTS_DIR : POSTS_DIR
}

function readPostsInDir(dir) {
  if (!fs.existsSync(dir)) return []
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('.'))
  return files
    .map((filename) => {
      const fullPath = path.join(dir, filename)
      const raw = fs.readFileSync(fullPath, 'utf8')
      const { frontmatter, body } = parseMarkdownPost(raw)
      const stat = fs.statSync(fullPath)
      const dateStr = formatHexoDateTime(frontmatter.date || stat.mtime)
      return {
        filename,
        title: String(frontmatter.title || filename.replace(/\.md$/i, '')),
        date: dateStr,
        categories: toStringList(frontmatter.categories),
        tags: toStringList(frontmatter.tags),
        cover: String(frontmatter.cover || ''),
        description: String(frontmatter.description || ''),
        password: String(frontmatter.password || ''),
        abstract: String(frontmatter.abstract || ''),
        body
      }
    })
    .sort((a, b) => new Date(b.date.replace(' ', 'T') + '+08:00') - new Date(a.date.replace(' ', 'T') + '+08:00'))
}

function readAllPostsAndDrafts() {
  return {
    posts: readPostsInDir(POSTS_DIR),
    drafts: readPostsInDir(DRAFTS_DIR)
  }
}

function sanitizePostFilename(filenameInput, dateStr, slugInput) {
  if (filenameInput) {
    const base = path.basename(String(filenameInput).trim())
    if (!base.endsWith('.md') || base.startsWith('.') || /[\\/:*?"<>|]/.test(base)) {
      throw new Error('无效的文章文件名')
    }
    return base
  }
  const datePrefix = (dateStr || formatHexoDateTime(new Date())).slice(0, 10)
  const rawSlug = String(slugInput || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const slug = rawSlug || `post-${Date.now().toString(36)}`
  return `${datePrefix}-${slug}.md`
}

function savePost(payload, scope = 'published') {
  if (!payload || typeof payload !== 'object') throw new Error('文章数据无效')
  const title = String(payload.title || '').trim()
  if (!title) throw new Error('文章标题不能为空')
  const dateStr = formatHexoDateTime(payload.date || new Date())
  if (!dateStr) throw new Error('文章日期格式无效')
  const categories = toStringList(payload.categories)
  const tags = toStringList(payload.tags)
  const cover = String(payload.cover || '').trim()
  if (cover && !isLocalOrHttps(cover)) throw new Error('封面地址须以 / 或 https:// 开头')
  const description = String(payload.description || '').trim()
  const body = String(payload.body || '').replace(/\r\n/g, '\n')

  const targetDir = dirForScope(scope)
  const filename = sanitizePostFilename(payload.filename, dateStr, payload.slug)
  const targetPath = path.resolve(targetDir, filename)
  if (!targetPath.startsWith(targetDir + path.sep)) throw new Error('非法文件路径')

  const frontmatter = { title, date: dateStr }
  if (categories.length) frontmatter.categories = categories
  if (tags.length) frontmatter.tags = tags
  if (cover) frontmatter.cover = cover
  if (description) frontmatter.description = description
  const password = String(payload.password || '').trim()
  const abstract = String(payload.abstract || '').trim()
  if (password) {
    frontmatter.password = password
    if (abstract) frontmatter.abstract = abstract
  }

  const fmText = yaml.dump(frontmatter, {
    lineWidth: -1,
    noRefs: true,
    quotingType: '"',
    forceQuotes: false
  }).trimEnd()

  fs.mkdirSync(targetDir, { recursive: true })
  fs.writeFileSync(targetPath, `---\n${fmText}\n---\n\n${body.trimEnd()}\n`, 'utf8')
  return { filename, ...readAllPostsAndDrafts() }
}

function deletePost(filenameInput, scope = 'published') {
  const targetDir = dirForScope(scope)
  const filename = sanitizePostFilename(filenameInput)
  const targetPath = path.resolve(targetDir, filename)
  if (!targetPath.startsWith(targetDir + path.sep)) throw new Error('非法文件路径')
  if (!fs.existsSync(targetPath)) throw new Error('未找到该文章文件')
  fs.unlinkSync(targetPath)
  return readAllPostsAndDrafts()
}

function movePost(filenameInput, fromScope, toScope) {
  if (fromScope === toScope) throw new Error('源目录与目标目录相同')
  const srcDir = dirForScope(fromScope)
  const dstDir = dirForScope(toScope)
  const filename = sanitizePostFilename(filenameInput)
  const srcPath = path.resolve(srcDir, filename)
  if (!srcPath.startsWith(srcDir + path.sep) || !fs.existsSync(srcPath)) {
    throw new Error('未找到要移动的文章文件')
  }
  fs.mkdirSync(dstDir, { recursive: true })
  let destName = filename
  let destPath = path.resolve(dstDir, destName)
  if (fs.existsSync(destPath)) {
    destName = filename.replace(/\.md$/i, `-${Date.now().toString(36)}.md`)
    destPath = path.resolve(dstDir, destName)
  }
  fs.renameSync(srcPath, destPath)
  return { filename: destName, ...readAllPostsAndDrafts() }
}

function parseSocialList(socialObj) {
  if (!socialObj || typeof socialObj !== 'object') return []
  return Object.entries(socialObj).map(([icon, rawVal]) => {
    const parts = String(rawVal || '').split('||').map((s) => s.trim())
    const color = (parts[2] || '').replace(/^['"]|['"]$/g, '')
    return {
      icon: icon.trim(),
      url: parts[0] || '',
      title: parts[1] || '',
      color
    }
  })
}

function readSiteSettings() {
  const hexoCfg = readYamlSafe(HEXO_CONFIG_FILE, {})
  const themeCfg = readYamlSafe(BUTTERFLY_CONFIG_FILE, {})
  const siteData = readYamlSafe(SITE_DATA_FILE, {})
  const subList = themeCfg.subtitle && Array.isArray(themeCfg.subtitle.sub)
    ? themeCfg.subtitle.sub.map(String)
    : []

  return {
    title: String(hexoCfg.title || ''),
    subtitle: String(hexoCfg.subtitle || ''),
    description: String(hexoCfg.description || ''),
    author: String(hexoCfg.author || ''),
    avatar: String((themeCfg.avatar && themeCfg.avatar.img) || ''),
    favicon: String(themeCfg.favicon || ''),
    home_background: String(siteData.home_background || ''),
    default_top_img: String(themeCfg.default_top_img || ''),
    author_description: String((themeCfg.aside && themeCfg.aside.card_author && themeCfg.aside.card_author.description) || ''),
    subtitle_enable: !(themeCfg.subtitle && themeCfg.subtitle.enable === false),
    subtitle_effect: Boolean(themeCfg.subtitle && themeCfg.subtitle.effect === true),
    subtitle_lines: subList,
    aside_enable: !(themeCfg.aside && themeCfg.aside.enable === false),
    cover_index_enable: Boolean(themeCfg.cover && themeCfg.cover.index_enable === true),
    readmode: themeCfg.readmode !== false,
    darkmode_enable: !(themeCfg.darkmode && themeCfg.darkmode.enable === false),
    site_lock_enabled: siteData.site_lock_enabled === true,
    site_lock_has_password: Boolean(siteData.site_lock_hash),
    site_lock_title: String(siteData.site_lock_title || ''),
    site_lock_message: String(siteData.site_lock_message || ''),
    social: parseSocialList(themeCfg.social)
  }
}

function saveSiteSettings(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('站点设置数据无效')
  const title = String(payload.title || '').trim()
  if (!title) throw new Error('站点名称不能为空')

  const avatar = String(payload.avatar || '').trim()
  const favicon = String(payload.favicon || '').trim()
  const homeBg = String(payload.home_background || '').trim()
  const defaultTopImg = String(payload.default_top_img || '').trim()

  for (const [label, val] of [
    ['头像地址', avatar],
    ['站点图标 (favicon)', favicon],
    ['首页背景图', homeBg],
    ['默认顶部背景图', defaultTopImg]
  ]) {
    if (val && !isLocalOrHttps(val)) {
      throw new Error(`${label}须以 / 或 https:// 开头`)
    }
  }

  // 1. Update _config.yml
  const hexoCfg = readYamlSafe(HEXO_CONFIG_FILE, {})
  hexoCfg.title = title
  hexoCfg.subtitle = String(payload.subtitle || '').trim()
  hexoCfg.description = String(payload.description || '').trim()
  hexoCfg.author = String(payload.author || '').trim() || title
  writeYamlSafe(HEXO_CONFIG_FILE, hexoCfg)

  // 2. Update source/_data/site.yml
  const siteData = readYamlSafe(SITE_DATA_FILE, {})
  siteData.home_background = homeBg
  const newLockPass = String(payload.site_lock_password || '').trim()
  if (newLockPass) {
    siteData.site_lock_hash = crypto.createHash('sha256').update(newLockPass, 'utf8').digest('hex')
  }
  const wantLock = Boolean(payload.site_lock_enabled)
  if (wantLock && !siteData.site_lock_hash) {
    throw new Error('开启整站密码锁前，请先设置访问密码')
  }
  siteData.site_lock_enabled = wantLock
  siteData.site_lock_title = String(payload.site_lock_title || '').trim()
  siteData.site_lock_message = String(payload.site_lock_message || '').trim()
  writeYamlSafe(SITE_DATA_FILE, siteData)

  // 3. Update _config.butterfly.yml
  const themeCfg = readYamlSafe(BUTTERFLY_CONFIG_FILE, {})
  themeCfg.avatar = { ...(themeCfg.avatar || {}), img: avatar || '/img/avatar.svg' }
  themeCfg.favicon = favicon || avatar || '/img/avatar.svg'
  themeCfg.default_top_img = defaultTopImg || null
  themeCfg.cover = { ...(themeCfg.cover || {}), index_enable: Boolean(payload.cover_index_enable) }
  themeCfg.aside = {
    ...(themeCfg.aside || {}),
    enable: payload.aside_enable !== false,
    card_author: {
      ...((themeCfg.aside && themeCfg.aside.card_author) || {}),
      description: String(payload.author_description || '').trim()
    }
  }
  const subLines = Array.isArray(payload.subtitle_lines)
    ? payload.subtitle_lines.map((s) => String(s).trim()).filter(Boolean)
    : String(payload.subtitle_lines || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  themeCfg.subtitle = {
    ...(themeCfg.subtitle || {}),
    enable: payload.subtitle_enable !== false,
    effect: Boolean(payload.subtitle_effect),
    source: false,
    sub: subLines.length ? subLines : ['把日常写下来，让生活留下回声。']
  }
  themeCfg.readmode = payload.readmode !== false
  themeCfg.darkmode = {
    ...(themeCfg.darkmode || {}),
    enable: payload.darkmode_enable !== false
  }
  const socialMap = {}
  if (Array.isArray(payload.social)) {
    for (const item of payload.social) {
      const icon = String((item && item.icon) || '').trim()
      const url = String((item && item.url) || '').trim()
      const label = String((item && item.title) || '').trim()
      const color = String((item && item.color) || '').trim()
      if (!icon || !url) continue
      socialMap[icon] = color
        ? `${url} || ${label || icon} || '${color}'`
        : `${url} || ${label || icon}`
    }
  }
  themeCfg.social = socialMap
  writeYamlSafe(BUTTERFLY_CONFIG_FILE, themeCfg)

  return readSiteSettings()
}

// ---------- Local Hexo Preview Server ----------
let previewProc = null

function checkPortAlive(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/', timeout: 1500 }, (res) => {
      res.destroy()
      resolve(true)
    })
    req.on('timeout', () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
  })
}

async function getPreviewStatus() {
  const alive = await checkPortAlive(PREVIEW_PORT)
  return {
    running: alive || Boolean(previewProc && !previewProc.killed),
    managed: Boolean(previewProc && !previewProc.killed),
    url: `http://localhost:${PREVIEW_PORT}/`
  }
}

async function startPreviewServer() {
  if (await checkPortAlive(PREVIEW_PORT)) {
    return { ok: true, running: true, url: `http://localhost:${PREVIEW_PORT}/`, message: '本地博客预览已在运行' }
  }
  const hexoBin = path.join(ROOT, 'node_modules', 'hexo-cli', 'bin', 'hexo')
  previewProc = spawn(process.execPath, [hexoBin, 'server', '-p', String(PREVIEW_PORT)], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true
  })
  previewProc.on('exit', () => { previewProc = null })
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500))
    if (await checkPortAlive(PREVIEW_PORT)) {
      return { ok: true, running: true, url: `http://localhost:${PREVIEW_PORT}/`, message: '本地博客预览已启动' }
    }
    if (!previewProc) break
  }
  return { ok: false, error: '启动本地 Hexo 预览超时，请检查端口 4000 是否被占用' }
}

function stopPreviewServer() {
  if (previewProc && !previewProc.killed) {
    try { previewProc.kill() } catch {}
    previewProc = null
    return { ok: true, running: false, message: '已停止本地预览服务' }
  }
  return { ok: true, running: false, message: '当前没有由管理台启动的预览服务' }
}

process.on('exit', () => {
  if (previewProc && !previewProc.killed) {
    try { previewProc.kill() } catch {}
  }
})
process.on('SIGINT', () => {
  stopPreviewServer()
  process.exit(0)
})

// ---------- OSS Asset Library ----------
function decodeXml(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
}

async function listOssObjects({ prefix = '', continuationToken = '', maxKeys = 100 } = {}) {
  const cfg = readOssConfig()
  const params = new URLSearchParams()
  params.set('list-type', '2')
  params.set('max-keys', String(Math.min(Math.max(Number(maxKeys) || 100, 1), 200)))
  if (prefix) params.set('prefix', prefix)
  if (continuationToken) params.set('continuation-token', continuationToken)

  const res = await ossRequest({ method: 'GET', cfg, query: params.toString() })
  const xml = res.text || ''
  const items = []
  const re = /<Contents>([\s\S]*?)<\/Contents>/g
  let m
  while ((m = re.exec(xml)) !== null) {
    const block = m[1]
    const key = decodeXml((block.match(/<Key>([\s\S]*?)<\/Key>/) || [])[1] || '')
    if (!key || key.endsWith('/')) continue
    const lastModified = (block.match(/<LastModified>([\s\S]*?)<\/LastModified>/) || [])[1] || ''
    const size = Number((block.match(/<Size>([\s\S]*?)<\/Size>/) || [])[1] || 0)
    const ext = path.extname(key).toLowerCase()
    const isImage = ['.jpg', '.jpeg', '.png', '.webp', '.avif', '.gif', '.svg'].includes(ext)
    const isAudio = ['.mp3', '.m4a', '.ogg', '.wav', '.aac', '.flac'].includes(ext)
    items.push({
      key,
      name: path.basename(key),
      url: buildPublicUrl(cfg, res.endpointHost, key),
      size,
      lastModified,
      isImage,
      isAudio
    })
  }
  items.sort((a, b) => new Date(b.lastModified || 0) - new Date(a.lastModified || 0))
  const isTruncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml)
  const nextToken = decodeXml((xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/) || [])[1] || '')
  return { items, isTruncated, nextToken, bucket: cfg.bucket, prefix: cfg.prefix || 'blog' }
}

async function deleteOssObject(key) {
  const cleanKey = String(key || '').replace(/^\/+/, '')
  if (!cleanKey) throw new Error('缺少要删除的文件路径 (key)')
  const cfg = readOssConfig()
  await ossRequest({ method: 'DELETE', cfg, objectKey: cleanKey })
  return { deleted: cleanKey }
}

// ---------- Custom Pages & Navigation Menu ----------
const CUSTOM_PAGES = [
  {
    id: 'moments',
    label: '动态页 (moments)',
    file: path.join(SOURCE_DIR, 'moments', 'index.md'),
    route: '/moments/',
    requiredTag: '{% moments %}',
    hint: '请保留正文中的 {% moments %} 标签，动态列表会渲染在该标签位置。'
  },
  {
    id: 'gallery',
    label: '相册页 (gallery)',
    file: path.join(SOURCE_DIR, 'gallery', 'index.md'),
    route: '/gallery/',
    requiredTag: '{% albums %}',
    hint: '请保留正文中的 {% albums %} 标签，相册网格会渲染在该标签位置。'
  },
  {
    id: 'private',
    label: '私人记录页 (private)',
    file: path.join(SOURCE_DIR, 'private', 'index.md'),
    route: '/private/',
    requiredTag: '',
    hint: '支持标准 Markdown 文案。'
  }
]

function readCustomPages() {
  return CUSTOM_PAGES.map((meta) => {
    const exists = fs.existsSync(meta.file)
    const raw = exists ? fs.readFileSync(meta.file, 'utf8') : ''
    const { frontmatter, body } = parseMarkdownPost(raw)
    return {
      id: meta.id,
      label: meta.label,
      route: meta.route,
      requiredTag: meta.requiredTag,
      hint: meta.hint,
      title: String(frontmatter.title || meta.label),
      body
    }
  })
}

function saveCustomPage(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('页面数据无效')
  const meta = CUSTOM_PAGES.find((p) => p.id === payload.id)
  if (!meta) throw new Error(`未知页面标识：${payload.id}`)
  const title = String(payload.title || '').trim()
  if (!title) throw new Error('页面标题不能为空')
  const body = String(payload.body || '').replace(/\r\n/g, '\n')
  if (meta.requiredTag && !body.includes(meta.requiredTag)) {
    throw new Error(`正文必须保留 ${meta.requiredTag} 标签，否则页面将无法渲染列表`)
  }
  const existing = fs.existsSync(meta.file) ? parseMarkdownPost(fs.readFileSync(meta.file, 'utf8')).frontmatter : {}
  const frontmatter = {
    ...existing,
    title,
    date: existing.date ? formatHexoDateTime(existing.date) : formatHexoDateTime(new Date()),
    type: existing.type || meta.id,
    comments: existing.comments === true
  }
  const fmText = yaml.dump(frontmatter, {
    lineWidth: -1,
    noRefs: true,
    quotingType: '"',
    forceQuotes: false
  }).trimEnd()
  fs.mkdirSync(path.dirname(meta.file), { recursive: true })
  fs.writeFileSync(meta.file, `---\n${fmText}\n---\n\n${body.trimEnd()}\n`, 'utf8')
  return readCustomPages()
}

function readMenu() {
  const themeCfg = readYamlSafe(BUTTERFLY_CONFIG_FILE, {})
  const menuObj = themeCfg.menu && typeof themeCfg.menu === 'object' ? themeCfg.menu : {}
  return Object.entries(menuObj).map(([name, val]) => {
    const parts = String(val || '').split('||').map((s) => s.trim())
    return {
      name: name.trim(),
      path: parts[0] || '/',
      icon: parts[1] || ''
    }
  })
}

function saveMenu(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('导航菜单至少保留 1 项')
  const menuMap = {}
  for (const item of items) {
    const name = String((item && item.name) || '').trim()
    const route = String((item && item.path) || '').trim()
    const icon = String((item && item.icon) || '').trim()
    if (!name || !route) throw new Error('菜单名称和路径不能为空')
    menuMap[name] = icon ? `${route} || ${icon}` : route
  }
  const themeCfg = readYamlSafe(BUTTERFLY_CONFIG_FILE, {})
  themeCfg.menu = menuMap
  writeYamlSafe(BUTTERFLY_CONFIG_FILE, themeCfg)
  return readMenu()
}

function runGit(args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: ROOT, timeout: 60000 }, (err, stdout, stderr) => {
      const output = (stdout + '\n' + stderr).trim()
      if (err) return reject(new Error(output || err.message))
      resolve(output)
    })
  })
}

async function publishMediaChanges() {
  const buildResult = await runNpmBuildAndCheck()
  if (!buildResult.ok) {
    return { ok: false, error: `构建校验未通过，已取消推送：${buildResult.output}` }
  }
  const targets = [
    '_config.yml',
    '_config.butterfly.yml',
    'source/_data/site.yml',
    'source/_data/albums.yml',
    'source/_data/music.yml',
    'source/_data/moments.yml',
    'source/moments/index.md',
    'source/gallery/index.md',
    'source/private/index.md',
    'source/_posts'
  ]
  const status = await runGit(['status', '--porcelain', '--', ...targets])
  let committed = false
  if (status.trim()) {
    await runGit(['add', '-A', '--', ...targets])
    const stamp = formatHexoDateTime(new Date()).slice(0, 16)
    await runGit(['commit', '-m', `content: update blog content (${stamp})`])
    committed = true
  }
  await runGit(['push', 'origin', 'master'])
  return {
    ok: true,
    message: committed
      ? '已自动提交站点设置与文章/动态/相册/歌单更新并推送到 GitHub，约 1 分钟后线上博客生效！'
      : '本地没有新的博客内容改动，已将已有提交推送到 GitHub！'
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${HOST}:${PORT}`)
    const pathname = parsedUrl.pathname

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveStaticFile(res, HTML_FILE)
    }

    // Serve local source/img and source/music for previews inside Studio
    if (req.method === 'GET' && (pathname.startsWith('/img/') || pathname.startsWith('/music/') || pathname.startsWith('/audio/'))) {
      const target = path.resolve(SOURCE_DIR, '.' + decodeURIComponent(pathname))
      if (!target.startsWith(SOURCE_DIR + path.sep)) {
        res.writeHead(403)
        return res.end('Forbidden')
      }
      return serveStaticFile(res, target)
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, sanitizeConfigForClient(readOssConfig()))
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readJson(req)
      const saved = writeOssConfig(body)
      return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(saved) })
    }

    if (req.method === 'POST' && pathname === '/api/oss/test') {
      const body = await readJson(req)
      const stored = readOssConfig()
      const cfg = {
        region: String(body.region || stored.region || '').trim(),
        bucket: String(body.bucket || stored.bucket || '').trim(),
        accessKeyId: String(body.accessKeyId || stored.accessKeyId || '').trim(),
        accessKeySecret: body.accessKeySecret && String(body.accessKeySecret).trim()
          ? String(body.accessKeySecret).trim()
          : stored.accessKeySecret,
        customDomain: String(body.customDomain ?? stored.customDomain ?? '').trim(),
        prefix: String(body.prefix ?? stored.prefix ?? 'blog').trim()
      }
      const result = await ossRequest({ method: 'GET', cfg, query: 'max-keys=1' })
      return sendJson(res, 200, {
        ok: true,
        message: `连接成功！Bucket「${cfg.bucket}」(${result.endpointHost}) 可正常访问。`
      })
    }

    if (req.method === 'POST' && pathname === '/api/oss/apply-cache') {
      const cfg = readOssConfig()
      const basePrefix = String(cfg.prefix || 'blog').replace(/^\/+|\/+$/g, '')
      const prefix = basePrefix ? `${basePrefix}/` : ''
      let token = ''
      let updated = 0
      const failed = []
      do {
        const page = await listOssObjects({ prefix, continuationToken: token, maxKeys: 100 })
        for (const item of page.items) {
          const ext = path.extname(item.key).toLowerCase()
          const mime = MIME_TYPES[ext] || 'application/octet-stream'
          const copySource = `/${cfg.bucket}/${item.key.split('/').map(encodeURIComponent).join('/')}`
          try {
            await ossRequest({
              method: 'PUT',
              cfg,
              objectKey: item.key,
              contentType: mime,
              ossHeaders: {
                'x-oss-copy-source': copySource,
                'x-oss-metadata-directive': 'REPLACE'
              },
              extraHeaders: {
                'Cache-Control': STRONG_CACHE_CONTROL
              }
            })
            updated++
          } catch (err) {
            failed.push(`${item.key}: ${err.message}`)
          }
        }
        token = page.isTruncated ? (page.nextToken || '') : ''
      } while (token)
      return sendJson(res, 200, {
        ok: true,
        updated,
        failed,
        message: failed.length
          ? `已为 ${updated} 个文件设置强缓存，${failed.length} 个失败`
          : `已成功为全部 ${updated} 个已有文件设置 1 年强缓存！`
      })
    }

    if (req.method === 'POST' && pathname === '/api/upload') {
      const cfg = readOssConfig()
      const rawName = decodeURIComponent(req.headers['x-file-name'] || 'upload.bin')
      const kind = String(req.headers['x-upload-kind'] || 'album')
      const ext = path.extname(rawName).toLowerCase()
      const contentType = req.headers['content-type'] && req.headers['content-type'] !== 'application/octet-stream'
        ? String(req.headers['content-type']).split(';')[0].trim()
        : (MIME_TYPES[ext] || 'application/octet-stream')
      const body = await readBodyBuffer(req, MAX_UPLOAD_BYTES)
      if (!body.length) return sendJson(res, 400, { ok: false, error: '上传文件内容为空' })

      const objectKey = generateObjectKey(cfg.prefix, kind, rawName)
      const result = await ossRequest({
        method: 'PUT',
        cfg,
        objectKey,
        body,
        contentType,
        extraHeaders: {
          'Cache-Control': STRONG_CACHE_CONTROL
        }
      })
      const url = buildPublicUrl(cfg, result.endpointHost, objectKey)
      return sendJson(res, 200, {
        ok: true,
        url,
        key: objectKey,
        size: body.length,
        filename: rawName
      })
    }

    if (req.method === 'GET' && pathname === '/api/albums') {
      return sendJson(res, 200, { ok: true, albums: readAlbums() })
    }

    if (req.method === 'POST' && pathname === '/api/albums') {
      const body = await readJson(req)
      const saved = validateAndSaveAlbums(body.albums)
      return sendJson(res, 200, { ok: true, albums: saved })
    }

    if (req.method === 'GET' && pathname === '/api/music') {
      return sendJson(res, 200, { ok: true, music: readMusic() })
    }

    if (req.method === 'POST' && pathname === '/api/music') {
      const body = await readJson(req)
      const saved = validateAndSaveMusic(body.music)
      return sendJson(res, 200, { ok: true, music: saved })
    }

    if (req.method === 'GET' && pathname === '/api/moments') {
      return sendJson(res, 200, { ok: true, moments: readMoments() })
    }

    if (req.method === 'POST' && pathname === '/api/moments') {
      const body = await readJson(req)
      const saved = validateAndSaveMoments(body.moments)
      return sendJson(res, 200, { ok: true, moments: saved })
    }

    if (req.method === 'GET' && pathname === '/api/posts') {
      return sendJson(res, 200, { ok: true, ...readAllPostsAndDrafts() })
    }

    if (req.method === 'POST' && pathname === '/api/posts') {
      const body = await readJson(req)
      const saved = savePost(body.post, body.scope || 'published')
      return sendJson(res, 200, { ok: true, ...saved })
    }

    if (req.method === 'DELETE' && pathname === '/api/posts') {
      const filename = parsedUrl.searchParams.get('filename') || ''
      const scope = parsedUrl.searchParams.get('scope') || 'published'
      const data = deletePost(filename, scope)
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'POST' && pathname === '/api/posts/move') {
      const body = await readJson(req)
      const moved = movePost(body.filename, body.from, body.to)
      return sendJson(res, 200, { ok: true, ...moved })
    }

    if (req.method === 'GET' && pathname === '/api/site') {
      return sendJson(res, 200, { ok: true, site: readSiteSettings() })
    }

    if (req.method === 'POST' && pathname === '/api/site') {
      const body = await readJson(req)
      const saved = saveSiteSettings(body.site)
      return sendJson(res, 200, { ok: true, site: saved })
    }

    if (req.method === 'GET' && pathname === '/api/preview/status') {
      return sendJson(res, 200, { ok: true, ...(await getPreviewStatus()) })
    }

    if (req.method === 'GET' && pathname === '/api/oss/objects') {
      const prefix = parsedUrl.searchParams.get('prefix') || ''
      const continuationToken = parsedUrl.searchParams.get('continuationToken') || ''
      const maxKeys = parsedUrl.searchParams.get('maxKeys') || '100'
      const data = await listOssObjects({ prefix, continuationToken, maxKeys })
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'DELETE' && pathname === '/api/oss/objects') {
      const key = parsedUrl.searchParams.get('key') || ''
      const data = await deleteOssObject(key)
      return sendJson(res, 200, { ok: true, ...data })
    }

    if (req.method === 'GET' && pathname === '/api/pages') {
      return sendJson(res, 200, { ok: true, pages: readCustomPages(), menu: readMenu() })
    }

    if (req.method === 'POST' && pathname === '/api/pages') {
      const body = await readJson(req)
      if (body.menu) {
        const menu = saveMenu(body.menu)
        return sendJson(res, 200, { ok: true, menu })
      }
      const pages = saveCustomPage(body.page)
      return sendJson(res, 200, { ok: true, pages })
    }

    if (req.method === 'POST' && pathname === '/api/preview/start') {
      const result = await startPreviewServer()
      return sendJson(res, result.ok ? 200 : 500, result)
    }

    if (req.method === 'POST' && pathname === '/api/preview/stop') {
      return sendJson(res, 200, stopPreviewServer())
    }

    if (req.method === 'POST' && pathname === '/api/site/build') {
      const result = await runNpmBuildAndCheck()
      return sendJson(res, result.ok ? 200 : 500, result)
    }

    if (req.method === 'POST' && pathname === '/api/site/publish') {
      const result = await publishMediaChanges()
      return sendJson(res, result.ok ? 200 : 500, result)
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' })
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err && err.message ? err.message : String(err) })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`博客媒体管理台已启动：http://${HOST}:${PORT}`)
  console.log('按 Ctrl+C 可停止服务。')
})
