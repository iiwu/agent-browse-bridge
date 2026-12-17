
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
