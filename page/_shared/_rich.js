
  const __drop = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'NOSCRIPT', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'IMG']);
  const __allow = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'B', 'I', 'U', 'S', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'A', 'SPAN']);
  const sanitize = (root) => {
    const walk = (el) => {
      for (const child of Array.from(el.children)) {
        if (__drop.has(child.tagName)) { child.remove(); continue; }
        if (!__allow.has(child.tagName)) { child.replaceWith(...Array.from(child.childNodes)); walk(el); return; }
        for (const attr of Array.from(child.attributes)) {
          const n = attr.name.toLowerCase();
          if (n === 'href') { if (!(attr.value.startsWith('http://') || attr.value.startsWith('https://'))) child.removeAttribute('href'); }
          else if (n === 'class' && (child.tagName === 'CODE' || child.tagName === 'PRE')) { const keep = attr.value.split(/\s+/).filter((x) => x.startsWith('language-') || x.startsWith('lang-')).join(' '); if (keep) child.setAttribute('class', keep); else child.removeAttribute('class'); }
          else if (n === 'title' || n === 'start') { /* keep */ }
          else child.removeAttribute(attr.name);
        }
        walk(child);
      }
    };
    walk(root);
    return root.innerHTML;
  };
  // Sanitizing is a full DOM walk + reparse, and read_transcript re-reads the whole mounted transcript on every
  // poll: cache by content hash (FNV-1a + djb2 + length; a message whose HTML changed hashes differently, so a
  // streaming reply never serves a stale partial). IMG stays dropped from the HTML on both sites — pictures
  // ship as attachment thumbnails (thumbOf below), exactly as muse already did. LRU-capped: streaming partials
  // and long transcripts would otherwise grow the map for the life of the page.
  const __abHash = (s) => { let a = 2166136261, b = 5381; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a ^= c; a = Math.imul(a, 16777619) >>> 0; b = ((b << 5) + b + c) >>> 0; } return a.toString(36) + '.' + b.toString(36) + ':' + s.length; };
  const sanitizeCached = (srcHtml) => {
    if (!window.__abSan) window.__abSan = new Map();
    const cache = window.__abSan;
    const key = __abHash(srcHtml);
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
    const tmp = document.createElement('div'); tmp.innerHTML = srcHtml;
    const html = sanitize(tmp);
    const out = { html, text: htmlToText(html) };
    cache.set(key, out);
    while (cache.size > 400) cache.delete(cache.keys().next().value);
    return out;
  };
  // Data-URL thumbnail (max 480 px wide) for an <img> whose src the console cannot load itself (blob: or
  // cookie-gated http:). Cached by src — redraw + JPEG-encode per poll was the other hot spot. '' on failure
  // (tainted canvas / not decoded yet); failures are not cached, so a later read can still succeed.
  const thumbOf = (im) => {
    if (!window.__abThumb) window.__abThumb = new Map();
    const cache = window.__abThumb;
    const src = im.getAttribute('src') || '';
    const hit = cache.get(src);
    if (hit) { cache.delete(src); cache.set(src, hit); return hit; }
    try {
      const w = Math.min(480, im.naturalWidth);
      const h = Math.max(1, Math.round(w * im.naturalHeight / im.naturalWidth));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(im, 0, 0, w, h);
      const url = c.toDataURL('image/jpeg', 0.82);
      cache.set(src, url);
      while (cache.size > 120) cache.delete(cache.keys().next().value);
      return url;
    } catch (e) { return ''; }
  };
  const htmlToText = (html) => {
    const h = document.createElement('div'); h.innerHTML = html;
    return h.innerHTML.replace(/<\/(td|th)>/gi, '\t').replace(/<\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\n{3,}/g, '\n\n').trim();
  };
  // The element whose direct children are the markdown blocks of a bubble (lowest common ancestor of p/ul/…):
  // muse renders replies as <div class="… flex flex-col gap-5"><p>…</p><ul>…</ul></div>. null for plain-text bubbles.
  const richRoot = (bubble) => {
    if (!bubble) return null;
    const blocks = [...bubble.querySelectorAll('p, ul, ol, h1, h2, h3, h4, h5, h6, pre, blockquote, table')];
    if (!blocks.length) return null;
    let anc = blocks[0];
    const others = blocks.slice(1);
    outer: while (anc && anc.parentElement) {
      anc = anc.parentElement;
      for (const n of others) if (!anc.contains(n)) continue outer;
      break;
    }
    return anc && anc !== bubble ? anc : null;
  };
