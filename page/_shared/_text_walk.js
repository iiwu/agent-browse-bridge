
  const __walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) { const t = n.parentElement && n.parentElement.tagName; return (t === 'SCRIPT' || t === 'STYLE' || t === 'NOSCRIPT') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; }
  });
  const __all = [...document.querySelectorAll('._1rkfhlb2')];
  let __sc = null;
  if (__all.length === 1) __sc = __all[0];
  else if (__all.length > 1) { const r = __all[0].getBoundingClientRect(); const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2)); __sc = (el && el.closest('._1rkfhlb2')) || __all[__all.length - 1]; }
  let __raw = ''; let __n; while ((__n = __walker.nextNode())) { if (__sc ? !__sc.contains(__n) : false) continue; __raw += __n.nodeValue; } __raw = __raw.replace(/\s+/g, ' ');