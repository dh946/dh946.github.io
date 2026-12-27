// Automatically optimize images across generated Hexo posts and pages:
// 1. Apply Aliyun OSS IMG resize + WebP compression (?x-oss-process=...) to raster OSS URLs
// 2. Ensure loading="lazy" and decoding="async" on all <img> tags

const OSS_HOST_RE = /^https:\/\/[^/?#]+\.oss-[^/?#]+\.aliyuncs\.com\//i
const RASTER_EXT_RE = /\.(?:jpe?g|png|webp|bmp)(?:$|[?#])/i

function ossImageUrl(url, width = 1200, quality = 82) {
  if (typeof url !== 'string' || !url) return url
  if (!OSS_HOST_RE.test(url)) return url
  if (!RASTER_EXT_RE.test(url)) return url
  if (/[?&]x-oss-process=/i.test(url)) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}x-oss-process=image/resize,w_${width},m_lfit/quality,q_${quality}/format,webp`
}

function optimizeImgTags(html) {
  if (typeof html !== 'string' || !html.includes('<img')) return html
  return html.replace(/<img\b([^>]*)>/gi, (full, attrs) => {
    // Do not modify images that already carry lightbox-specific attributes
    // (handled explicitly by site-content.js with dedicated thumbnail + preview sizes)
    let next = attrs
    if (!/\bdata-lightbox-src=/i.test(next)) {
      next = next.replace(/\bsrc=(["'])([^"']+)\1/i, (m, q, url) => {
        return `src=${q}${ossImageUrl(url, 1200, 82)}${q}`
      })
    }
    if (!/\bloading=/i.test(next)) {
      next += ' loading="lazy"'
    }
    if (!/\bdecoding=/i.test(next)) {
      next += ' decoding="async"'
    }
    return `<img${next}>`
  })
}

// Run after math-protect (priority 5) so we don't touch anything unexpected
hexo.extend.filter.register('after_post_render', function (data) {
  if (!data || typeof data.content !== 'string') return data
  data.content = optimizeImgTags(data.content)
  return data
}, 15)
