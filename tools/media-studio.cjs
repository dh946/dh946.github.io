const http = require('node:http')
const https = require('node:https')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const yaml = require('js-yaml')

const ROOT = path.resolve(__dirname, '..')
const SOURCE_DIR = path.join(ROOT, 'source')
const ALBUMS_FILE = path.join(SOURCE_DIR, '_data', 'albums.yml')
const MUSIC_FILE = path.join(SOURCE_DIR, '_data', 'music.yml')
const OSS_CONFIG_FILE = path.join(ROOT, '.env.oss.json')
const HTML_FILE = path.join(__dirname, 'media-studio.html')

const HOST = '127.0.0.1'
const PORT = Number(process.env.STUDIO_PORT || 4100)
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

function signOssV1({ method, contentType = '', dateGMT, bucket, objectKey = '', accessKeyId, accessKeySecret }) {
  const resource = objectKey ? `/${bucket}/${objectKey}` : `/${bucket}/`
  const stringToSign = `${method}\n\n${contentType}\n${dateGMT}\n${resource}`
  const signature = crypto
    .createHmac('sha1', accessKeySecret)
    .update(stringToSign, 'utf8')
    .digest('base64')
  return `OSS ${accessKeyId}:${signature}`
}

function ossRequest({ method, cfg, objectKey = '', query = '', body = null, contentType = '' }) {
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
      accessKeyId: cfg.accessKeyId,
      accessKeySecret: cfg.accessKeySecret
    })
    const urlPath = objectKey
      ? '/' + objectKey.split('/').map(encodeURIComponent).join('/') + (query ? `?${query}` : '')
      : '/' + (query ? `?${query}` : '')

    const headers = {
      Host: host,
      Date: dateGMT,
      Authorization: auth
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
  const folder = kind === 'music' ? 'music' : kind === 'cover' ? 'covers' : 'albums'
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
        file: String(t.file || ''),
        cover: String(t.cover || '')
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
    const file = String(track.file || '').trim()
    const cover = String(track.cover || '').trim()
    if (!title) throw new Error(`第 ${idx + 1} 首曲目缺少名称`)
    if (!isLocalOrHttps(file)) throw new Error(`曲目「${title}」的音频地址须以 / 或 https:// 开头`)
    if (cover && !isLocalOrHttps(cover)) throw new Error(`曲目「${title}」的封面地址须以 / 或 https:// 开头`)
    const item = { title }
    if (artist) item.artist = artist
    item.file = file
    if (cover) item.cover = cover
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
  const targets = ['source/_data/albums.yml', 'source/_data/music.yml']
  const status = await runGit(['status', '--porcelain', '--', ...targets])
  let committed = false
  if (status.trim()) {
    await runGit(['add', '--', ...targets])
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
    await runGit(['commit', '-m', `content: update media (${stamp})`])
    committed = true
  }
  await runGit(['push', 'origin', 'master'])
  return {
    ok: true,
    message: committed
      ? '已自动提交相册/歌单更新并推送到 GitHub，约 1 分钟后线上博客生效！'
      : '本地没有新的相册/歌单改动，已将已有提交推送到 GitHub！'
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
        contentType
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
