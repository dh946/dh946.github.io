(() => {
  const config = window.BLOG_MUSIC_CONFIG || {}
  if (config.enabled === false) return

  const root = document.getElementById('blog-music-player')
  if (!root) return
  const tracks = Array.isArray(config.tracks) ? config.tracks : []

  const STORAGE_KEY = 'blog_music_collapsed'
  const readCollapsedPref = () => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY)
      if (saved === '1') return true
      if (saved === '0') return false
    } catch {}
    // Default to collapsed floating button on mobile screens so it doesn't block content
    return window.innerWidth <= 768
  }

  const fab = document.createElement('button')
  fab.type = 'button'
  fab.className = 'blog-player-fab'
  fab.setAttribute('aria-label', '展开音乐播放器')
  fab.title = '展开音乐播放器'
  fab.innerHTML = `<span class="blog-player-fab-icon" aria-hidden="true">♪</span><img class="blog-player-fab-cover" alt="" hidden>`

  const card = document.createElement('section')
  card.className = 'blog-player-card'
  card.innerHTML = `
    <div class="blog-player-main no-cover">
      <img class="blog-player-cover" alt="音乐封面" hidden>
      <div class="blog-player-meta">
        <strong class="blog-player-title">站点音乐</strong>
        <span class="blog-player-status" aria-live="polite"></span>
      </div>
      <div class="blog-player-controls">
        <button type="button" data-action="previous" aria-label="上一首" title="上一首">◀</button>
        <button type="button" class="blog-player-toggle" data-action="toggle" aria-label="播放" title="播放">▶</button>
        <button type="button" data-action="next" aria-label="下一首" title="下一首">▶▶</button>
        <button type="button" class="blog-player-minimize" data-action="collapse" aria-label="收起播放器" title="收起播放器">×</button>
      </div>
    </div>
    <div class="blog-player-lyric" hidden aria-live="polite"></div>
    <div class="blog-player-progress" hidden>
      <span data-current>0:00</span>
      <input type="range" min="0" max="1000" value="0" aria-label="播放进度">
      <span data-duration>0:00</span>
    </div>
    <details class="blog-player-list" hidden>
      <summary>播放列表</summary>
      <div class="blog-player-playlists" hidden></div>
      <ul></ul>
    </details>
    <audio preload="none" playsinline></audio>`
  root.append(fab, card)

  const mainRow = card.querySelector('.blog-player-main')
  const fabCover = fab.querySelector('.blog-player-fab-cover')
  const fabIcon = fab.querySelector('.blog-player-fab-icon')
  const audio = card.querySelector('audio')
  const title = card.querySelector('.blog-player-title')
  const status = card.querySelector('.blog-player-status')
  const cover = card.querySelector('.blog-player-cover')
  const toggle = card.querySelector('[data-action="toggle"]')
  const lyricBox = card.querySelector('.blog-player-lyric')
  const progress = card.querySelector('.blog-player-progress')
  const seek = progress.querySelector('input')
  const currentTime = progress.querySelector('[data-current]')
  const duration = progress.querySelector('[data-duration]')
  const list = card.querySelector('.blog-player-list')
  const playlistsBar = list.querySelector('.blog-player-playlists')
  const listItems = list.querySelector('ul')
  let active = -1
  let selectedPlaylist = '全部'
  let lyricLines = []
  let activeLyricIndex = -1
  let lyricRequestId = 0

  const AUTO_COLLAPSE_MS = 6000
  let autoCollapseTimer = null
  let isHoveringCard = false

  const clearAutoCollapse = () => {
    if (autoCollapseTimer) {
      window.clearTimeout(autoCollapseTimer)
      autoCollapseTimer = null
    }
  }

  const scheduleAutoCollapse = () => {
    clearAutoCollapse()
    if (root.classList.contains('is-collapsed') || isHoveringCard || list.open) return
    autoCollapseTimer = window.setTimeout(() => {
      if (!isHoveringCard && !list.open) {
        setCollapsed(true)
      }
    }, AUTO_COLLAPSE_MS)
  }

  const setCollapsed = collapsed => {
    root.classList.toggle('is-collapsed', collapsed)
    fab.setAttribute('aria-expanded', String(!collapsed))
    try { window.localStorage.setItem(STORAGE_KEY, collapsed ? '1' : '0') } catch {}
    if (collapsed) clearAutoCollapse()
    else scheduleAutoCollapse()
  }

  fab.addEventListener('click', () => setCollapsed(false))
  card.querySelector('[data-action="collapse"]').addEventListener('click', () => setCollapsed(true))
  card.addEventListener('mouseenter', () => { isHoveringCard = true; clearAutoCollapse() })
  card.addEventListener('mouseleave', () => { isHoveringCard = false; scheduleAutoCollapse() })
  ;['pointerdown', 'click', 'input', 'change', 'keydown'].forEach(evt => {
    card.addEventListener(evt, () => {
      if (!root.classList.contains('is-collapsed')) scheduleAutoCollapse()
    })
  })
  list.addEventListener('toggle', () => {
    if (list.open) clearAutoCollapse()
    else scheduleAutoCollapse()
  })
  document.addEventListener('click', event => {
    if (!root.classList.contains('is-collapsed') && !root.contains(event.target)) {
      setCollapsed(true)
    }
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !root.classList.contains('is-collapsed')) {
      setCollapsed(true)
    }
  })
  setCollapsed(readCollapsedPref())

  const formatTime = seconds => {
    if (!Number.isFinite(seconds)) return '0:00'
    const minutes = Math.floor(seconds / 60)
    return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
  }

  const parseLrc = text => {
    if (!text) return []
    const lines = []
    text.split(/\r?\n/).forEach(raw => {
      const content = raw.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim()
      if (!content) return
      const matches = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
      matches.forEach(m => {
        const min = Number(m[1])
        const sec = Number(m[2])
        const fracRaw = m[3] || '0'
        const frac = Number(fracRaw) / Math.pow(10, fracRaw.length)
        lines.push({ time: min * 60 + sec + frac, text: content })
      })
    })
    return lines.sort((a, b) => a.time - b.time)
  }

  const updateLyric = currentSec => {
    if (!lyricLines.length) {
      lyricBox.hidden = true
      return
    }
    let idx = -1
    for (let i = 0; i < lyricLines.length; i++) {
      if (currentSec + 0.15 >= lyricLines[i].time) idx = i
      else break
    }
    if (idx !== activeLyricIndex) {
      activeLyricIndex = idx
      lyricBox.textContent = idx >= 0 ? lyricLines[idx].text : lyricLines[0].text
    }
    lyricBox.hidden = false
  }

  const loadTrackLyric = rawLrc => {
    const reqId = ++lyricRequestId
    lyricLines = []
    activeLyricIndex = -1
    lyricBox.textContent = ''
    lyricBox.hidden = true
    if (!rawLrc || typeof rawLrc !== 'string') return
    const trimmed = rawLrc.trim()
    if (!trimmed) return

    const isUrl = /^(\/(?!\/)|https?:\/\/)/i.test(trimmed) && !trimmed.includes('\n')
    if (!isUrl) {
      lyricLines = parseLrc(trimmed)
      if (lyricLines.length) updateLyric(audio.currentTime || 0)
      return
    }
    fetch(trimmed)
      .then(res => (res.ok ? res.text() : ''))
      .then(text => {
        if (reqId !== lyricRequestId) return
        lyricLines = parseLrc(text)
        if (lyricLines.length) updateLyric(audio.currentTime || 0)
      })
      .catch(() => {})
  }

  const setPlaying = playing => {
    toggle.textContent = playing ? 'Ⅱ' : '▶'
    toggle.setAttribute('aria-label', playing ? '暂停' : '播放')
    toggle.title = playing ? '暂停' : '播放'
    fab.classList.toggle('is-playing', playing)
  }

  const selectTrack = (index, play) => {
    if (!tracks.length) return
    active = (index + tracks.length) % tracks.length
    const track = tracks[active]
    title.textContent = track.title
    status.textContent = track.artist || '自定义歌单'
    if (track.cover) {
      cover.src = track.cover
      cover.hidden = false
      mainRow.classList.remove('no-cover')
      fabCover.src = track.cover
      fabCover.hidden = false
      fabIcon.hidden = true
    } else {
      cover.removeAttribute('src')
      cover.hidden = true
      mainRow.classList.add('no-cover')
      fabCover.removeAttribute('src')
      fabCover.hidden = true
      fabIcon.hidden = false
    }
    loadTrackLyric(track.lrc)
    ;[...listItems.querySelectorAll('button')].forEach(button => {
      button.setAttribute('aria-current', String(Number(button.dataset.trackIndex) === active))
    })
    if (play) {
      if (audio.getAttribute('src') !== track.file) {
        audio.src = track.file
      }
      const attempt = audio.play()
      if (attempt && typeof attempt.catch === 'function') {
        attempt.catch(() => { status.textContent = '自动播放受浏览器限制，请点播放' })
      }
    } else {
      audio.pause()
      audio.removeAttribute('src')
      currentTime.textContent = '0:00'
      duration.textContent = '0:00'
      seek.value = '0'
      setPlaying(false)
    }
  }

  if (!tracks.length) {
    status.textContent = '在后台添加音频后即可播放'
    card.querySelectorAll('[data-action]:not([data-action="collapse"])').forEach(button => { button.disabled = true })
    return
  }

  progress.hidden = false
  list.hidden = false
  const playlists = [...new Set(tracks.map(t => (t.playlist || '').trim()).filter(Boolean))]
  const getVisibleIndices = () => {
    if (selectedPlaylist === '全部' || !playlists.length) {
      return tracks.map((_, i) => i)
    }
    return tracks
      .map((t, i) => ((t.playlist || '').trim() === selectedPlaylist ? i : -1))
      .filter(i => i >= 0)
  }

  const renderListItems = () => {
    listItems.innerHTML = ''
    getVisibleIndices().forEach(index => {
      const track = tracks[index]
      const item = document.createElement('li')
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.trackIndex = String(index)
      button.textContent = track.title
      button.setAttribute('aria-current', String(index === active))
      const subParts = []
      if (track.artist) subParts.push(track.artist)
      if (track.playlist && selectedPlaylist === '全部') subParts.push(track.playlist)
      if (subParts.length) {
        const meta = document.createElement('small')
        meta.textContent = subParts.join(' · ')
        button.append(meta)
      }
      button.addEventListener('click', () => {
        selectTrack(index, true)
        list.open = false
      })
      item.append(button)
      listItems.append(item)
    })
  }

  if (playlists.length > 0) {
    playlistsBar.hidden = false
    const allTabs = ['全部', ...playlists]
    allTabs.forEach(name => {
      const chip = document.createElement('button')
      chip.type = 'button'
      chip.className = 'blog-player-chip' + (name === selectedPlaylist ? ' is-active' : '')
      chip.textContent = name
      chip.addEventListener('click', () => {
        selectedPlaylist = name
        playlistsBar.querySelectorAll('.blog-player-chip').forEach(el => {
          el.classList.toggle('is-active', el === chip)
        })
        renderListItems()
      })
      playlistsBar.append(chip)
    })
  }

  renderListItems()

  const stepTrack = delta => {
    const visible = getVisibleIndices()
    if (!visible.length) return
    const pos = visible.indexOf(active)
    const nextPos = pos < 0 ? 0 : (pos + delta + visible.length) % visible.length
    selectTrack(visible[nextPos], true)
  }

  card.querySelector('[data-action="previous"]').addEventListener('click', () => stepTrack(-1))
  card.querySelector('[data-action="next"]').addEventListener('click', () => stepTrack(1))
  toggle.addEventListener('click', () => {
    if (audio.paused) {
      if (active < 0 || !audio.getAttribute('src')) selectTrack(active < 0 ? 0 : active, true)
      else audio.play().catch(() => { status.textContent = '请再次点击播放，浏览器限制了自动播放' })
    } else {
      audio.pause()
    }
  })
  audio.addEventListener('play', () => setPlaying(true))
  audio.addEventListener('pause', () => setPlaying(false))
  audio.addEventListener('loadedmetadata', () => { duration.textContent = formatTime(audio.duration) })
  audio.addEventListener('timeupdate', () => {
    currentTime.textContent = formatTime(audio.currentTime)
    duration.textContent = formatTime(audio.duration)
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      seek.value = String(Math.round(audio.currentTime / audio.duration * 1000))
    }
    updateLyric(audio.currentTime)
  })
  audio.addEventListener('error', () => { status.textContent = '音频暂时无法读取，请检查文件或网络' })
  audio.addEventListener('ended', () => {
    if (config.loop === 'one') {
      audio.currentTime = 0
      audio.play().catch(() => {})
    } else if (config.loop === 'all' || active < tracks.length - 1) {
      stepTrack(1)
    } else {
      setPlaying(false)
      status.textContent = '播放完成'
    }
  })
  seek.addEventListener('input', () => {
    if (Number.isFinite(audio.duration)) audio.currentTime = Number(seek.value) / 1000 * audio.duration
  })

  selectTrack(0, Boolean(config.autoplay))
})()
