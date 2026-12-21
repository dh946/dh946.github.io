// Protect LaTeX math expressions ($...$ and $$...$$) from hexo-renderer-marked
// so underscores, asterisks, backslashes, and angle brackets inside formulas are
// preserved verbatim for Butterfly's MathJax renderer (script[type^="math/tex"]).

function escapeScriptClose(tex) {
  return tex.replace(/<\/script/gi, '<\\/script')
}

function protectMath(markdown, store) {
  if (typeof markdown !== 'string' || !markdown.includes('$')) return markdown

  const codePlaceholders = []
  const saveCode = (match) => {
    const token = `HEXOCODEPLACEHOLDER${codePlaceholders.length}END`
    codePlaceholders.push(match)
    return token
  }

  // 1. Temporarily mask fenced code blocks and inline code spans
  let text = markdown.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g, saveCode)
  text = text.replace(/(`[^`\n]+`)/g, saveCode)

  // 2. Mask display math: $$...$$
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (match, tex) => {
    const id = store.length
    store.push({ display: true, tex: tex.trim() })
    return `HEXOMATHBLOCK${id}END`
  })

  // 3. Mask inline math: $...$ (avoid escaped \$, currency like "$100 ", and empty $$)
  text = text.replace(/(?<!\\)\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)(?<!\\)\$/g, (match, tex) => {
    // Skip lone numeric currency ranges only when both sides look like plain prose,
    // while keeping expressions like $10\text{ dB}$, $1/10$, $N=1000$.
    const id = store.length
    store.push({ display: false, tex })
    return `HEXOMATHINLINE${id}END`
  })

  // 4. Restore code blocks and inline code spans
  text = text.replace(/HEXOCODEPLACEHOLDER(\d+)END/g, (_, idx) => codePlaceholders[Number(idx)])
  return text
}

function restoreMath(html, store) {
  if (!Array.isArray(store) || store.length === 0 || typeof html !== 'string') return html

  return html.replace(/HEXOMATH(BLOCK|INLINE)(\d+)END/g, (match, kind, idx) => {
    const entry = store[Number(idx)]
    if (!entry) return match
    const safeTex = escapeScriptClose(entry.tex)
    if (entry.display || kind === 'BLOCK') {
      return `<script type="math/tex; mode=display">${safeTex}</script>`
    }
    return `<script type="math/tex">${safeTex}</script>`
  })
}

hexo.extend.filter.register('before_post_render', function (data) {
  if (!data || typeof data.content !== 'string') return data
  const store = []
  data.content = protectMath(data.content, store)
  if (store.length > 0) {
    data._mathStore = store
  }
  return data
}, 5)

hexo.extend.filter.register('after_post_render', function (data) {
  if (!data || !data._mathStore || typeof data.content !== 'string') return data
  data.content = restoreMath(data.content, data._mathStore)
  return data
}, 5)
