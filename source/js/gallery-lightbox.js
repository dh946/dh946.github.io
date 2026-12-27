(() => {
  if (window.__BLOG_LIGHTBOX_INIT__) return
  window.__BLOG_LIGHTBOX_INIT__ = true

  let overlay = null
  let lbImg = null
  let lbCounter = null
  let lbRaw = null
  let items = []
  let current = 0

  function ensureOverlay() {
    if (overlay) return
    overlay = document.createElement('div')
    overlay.className = 'album-lightbox'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.innerHTML = `
      <div class="album-lb-top">
        <span class="album-lb-counter"></span>
        <div class="album-lb-actions">
          <a class="album-lb-raw" href="#" target="_blank" rel="noopener">查看原图</a>
          <button type="button" class="album-lb-close" aria-label="关闭">关闭 (Esc)</button>
        </div>
      </div>
      <button type="button" class="album-lb-nav album-lb-prev" aria-label="上一张">‹</button>
      <img class="album-lb-img" src="" alt="大图预览">
      <button type="button" class="album-lb-nav album-lb-next" aria-label="下一张">›</button>
    `
    document.body.appendChild(overlay)
    lbImg = overlay.querySelector('.album-lb-img')
    lbCounter = overlay.querySelector('.album-lb-counter')
    lbRaw = overlay.querySelector('.album-lb-raw')

    overlay.querySelector('.album-lb-close').addEventListener('click', close)
    overlay.querySelector('.album-lb-prev').addEventListener('click', e => {
      e.stopPropagation()
      show(current - 1)
    })
    overlay.querySelector('.album-lb-next').addEventListener('click', e => {
      e.stopPropagation()
      show(current + 1)
    })
    overlay.addEventListener('click', e => {
      if (e.target === overlay) close()
    })

    // Swipe support on mobile
    let touchStartX = 0
    overlay.addEventListener('touchstart', e => {
      touchStartX = e.changedTouches[0].clientX
    }, { passive: true })
    overlay.addEventListener('touchend', e => {
      const dx = e.changedTouches[0].clientX - touchStartX
      if (Math.abs(dx) > 50) {
        show(dx < 0 ? current + 1 : current - 1)
      }
    }, { passive: true })
  }

  function show(index) {
    if (!items.length) return
    current = (index + items.length) % items.length
    const entry = items[current]
    lbImg.src = entry.src
    lbImg.alt = entry.caption || `照片 ${current + 1}`
    lbRaw.href = entry.raw || entry.src
    lbCounter.textContent = entry.caption || `${current + 1} / ${items.length}`
    overlay.classList.add('is-open')
    document.documentElement.classList.add('album-lb-lock')
  }

  function close() {
    if (!overlay) return
    overlay.classList.remove('is-open')
    document.documentElement.classList.remove('album-lb-lock')
  }

  // Event delegation works seamlessly with Butterfly PJAX
  document.addEventListener('click', e => {
    const img = e.target.closest('[data-album-gallery] img[data-lightbox-src]')
    if (!img) return
    e.preventDefault()
    const gallery = img.closest('[data-album-gallery]')
    const imgs = [...gallery.querySelectorAll('img[data-lightbox-src]')]
    items = imgs.map((el, idx) => ({
      src: el.getAttribute('data-lightbox-src') || el.src,
      raw: el.getAttribute('data-lightbox-raw') || el.getAttribute('data-lightbox-src') || el.src,
      caption: el.getAttribute('data-lightbox-caption') || `${idx + 1} / ${imgs.length}`
    }))
    const clickedIdx = imgs.indexOf(img)
    ensureOverlay()
    show(clickedIdx >= 0 ? clickedIdx : 0)
  })

  document.addEventListener('keydown', e => {
    if (!overlay || !overlay.classList.contains('is-open')) return
    if (e.key === 'Escape') close()
    if (e.key === 'ArrowLeft') show(current - 1)
    if (e.key === 'ArrowRight') show(current + 1)
  })
})()
