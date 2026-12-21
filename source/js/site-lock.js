(() => {
  const cfg = window.BLOG_SITE_LOCK || {}
  if (!cfg.enabled || !cfg.passwordHash) return

  const SESSION_KEY = 'blog_site_lock_ok'
  const LOCAL_KEY = 'blog_site_lock_remember'
  const expected = String(cfg.passwordHash).trim().toLowerCase()

  const isUnlocked = () => {
    try {
      return (
        window.sessionStorage.getItem(SESSION_KEY) === expected ||
        window.localStorage.getItem(LOCAL_KEY) === expected
      )
    } catch {
      return false
    }
  }

  if (isUnlocked()) return

  document.documentElement.classList.add('is-site-locked')

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(String(text))
    if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
      const buf = await window.crypto.subtle.digest('SHA-256', data)
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('')
    }
    throw new Error('当前浏览器环境不支持 Web Crypto（请使用 HTTPS 或 localhost 访问）')
  }

  function mountOverlay() {
    if (document.getElementById('site-lock-overlay')) return
    const overlay = document.createElement('div')
    overlay.id = 'site-lock-overlay'
    overlay.className = 'site-lock-overlay'
    overlay.setAttribute('role', 'dialog')
    overlay.setAttribute('aria-modal', 'true')
    overlay.innerHTML = `
      <form class="site-lock-card" id="site-lock-form">
        <div class="site-lock-icon" aria-hidden="true">🔒</div>
        <h1 class="site-lock-title"></h1>
        <p class="site-lock-msg"></p>
        <input id="site-lock-input" class="site-lock-input" type="password" autocomplete="current-password" placeholder="请输入访问密码" required>
        <label class="site-lock-remember">
          <input id="site-lock-remember" type="checkbox" checked> 记住本设备登录状态
        </label>
        <button id="site-lock-submit" class="site-lock-btn" type="submit">进入博客</button>
        <div id="site-lock-error" class="site-lock-error" aria-live="polite"></div>
      </form>
    `
    overlay.querySelector('.site-lock-title').textContent = cfg.title || '访问验证'
    overlay.querySelector('.site-lock-msg').textContent = cfg.message || '请输入访问密码后继续浏览'
    document.body.appendChild(overlay)

    const form = overlay.querySelector('#site-lock-form')
    const input = overlay.querySelector('#site-lock-input')
    const remember = overlay.querySelector('#site-lock-remember')
    const errorEl = overlay.querySelector('#site-lock-error')
    const submitBtn = overlay.querySelector('#site-lock-submit')
    setTimeout(() => input.focus(), 80)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const pass = input.value
      errorEl.textContent = ''
      submitBtn.disabled = true
      try {
        const digest = await sha256Hex(pass)
        if (digest === expected) {
          try {
            window.sessionStorage.setItem(SESSION_KEY, expected)
            if (remember.checked) window.localStorage.setItem(LOCAL_KEY, expected)
            else window.localStorage.removeItem(LOCAL_KEY)
          } catch {}
          document.documentElement.classList.remove('is-site-locked')
          overlay.remove()
        } else {
          errorEl.textContent = '密码不正确，请重试'
          input.value = ''
          input.focus()
        }
      } catch (err) {
        errorEl.textContent = err.message || '校验失败'
      } finally {
        submitBtn.disabled = false
      }
    })
  }

  if (document.body) mountOverlay()
  else document.addEventListener('DOMContentLoaded', mountOverlay)
})()
