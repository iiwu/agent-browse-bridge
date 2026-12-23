(async () => {
  // Attachment download through the page's own session, in phases the hub drives one eval at a time:
  //   direct  — locate the attachment; if it has a fetchable URL (img src, link href, hark card PDF) fetch it
  //             in-page (cookies/blob: included) and stash the Blob on window.__abDl. Else {needClick:true}.
  //   click   — arm a short-lived anchor-click hook, then click the card/button so the site opens its preview
  //             (or starts a download the hook captures instead of saving to the user's Downloads folder).
  //   harvest — take whatever the click produced: a captured download anchor, a Download link/button in the
  //             preview dialog, the preview image, or (hark summary / muse file preview) the preview text.
  //   chunk   — return the next base64 slice of window.__abDl (offset placeholder), so big files never cross
  //             the relay in one eval.
  const phase = {{phase}};
  const name = {{name}};
  const offset = Number({{offset}}) || 0;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const store = (blob, fname) => {
    window.__abDl = { blob, name: fname || name, mime: blob.type || '', size: blob.size };
    return JSON.stringify({ ok: true, name: window.__abDl.name, mime: window.__abDl.mime, size: blob.size });
  };
  const fetchBlob = async (url) => {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.blob();
  };
  const imgBlob = async (im) => {
    try { return await fetchBlob(im.currentSrc || im.src); } catch (e) { /* CORS/tainted: canvas below */ }
    const c = document.createElement('canvas');
    c.width = im.naturalWidth; c.height = im.naturalHeight;
    c.getContext('2d').drawImage(im, 0, 0);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('canvas empty'))), 'image/png'));
  };
  // First match wins: the API addresses an attachment by name only, so duplicates are inherently ambiguous.
  const locate = () => {
    // Images (both sites): alt text is the attachment name the transcript reported.
    const imgs = [...document.querySelectorAll('img')].filter((im) => /^(blob:|https?:|data:)/.test(im.getAttribute('src') || ''));
    let im = imgs.find((x) => norm(x.getAttribute('alt')) === name);
    if (im) return { el: im, img: im, url: im.currentSrc || im.src };
    // muse agent file cards: [data-testid^=hatch-chat-file-card-<hex>], name in a [title] span.
    for (const c of document.querySelectorAll('[data-testid^="hatch-chat-file-card-"]')) {
      const t = c.querySelector('[title]');
      if ((t && t.getAttribute('title') === name) || norm(c.textContent).endsWith(name)) return { el: c };
    }
    // hark file buttons open a preview; there is no direct URL on them.
    for (const b of document.querySelectorAll('button')) {
      if (norm(b.getAttribute('aria-label')) === 'Open preview for ' + name) return { el: b };
    }
    // hark summary/artifact cards: the transcript advertises /api/messages/<id>/pdf for them; the preview
    // text is the fallback when that endpoint does not answer.
    for (const c of document.querySelectorAll('[data-testid="summary-card"], [data-artifact-card="true"]')) {
      const title = norm((c.querySelector('[data-testid="card-title-stack"]') || c.querySelector('p') || {}).textContent);
      if (title === name) {
        const row = c.closest('[data-message-id]');
        const mid = row ? row.getAttribute('data-message-id') : '';
        return { el: c, card: c, url: mid ? '/api/messages/' + mid + '/pdf' : '', fname: /\.pdf$/i.test(name) ? name : name + '.pdf' };
      }
    }
    // muse user-upload cards: button[aria-label="<name>, <kind>"].
    for (const b of document.querySelectorAll('button[aria-label]')) {
      if ((b.getAttribute('aria-label') || '').startsWith(name + ', ')) return { el: b };
    }
    // Plain links whose download name / label / href filename is the attachment name.
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      const base = decodeURIComponent(href.split(/[?#]/)[0].split('/').pop() || '');
      if (a.getAttribute('download') === name || norm(a.textContent) === name || base === name) {
        if (/^(blob:|data:|https?:|\/)/.test(href)) return { el: a, url: a.href, fname: a.getAttribute('download') || name };
        return { el: a };
      }
    }
    im = imgs.find((x) => decodeURIComponent((x.getAttribute('src') || '').split(/[?#]/)[0].split('/').pop() || '') === name);
    if (im) return { el: im, img: im, url: im.currentSrc || im.src };
    return null;
  };

  if (phase === 'direct') {
    const hit = locate();
    if (!hit) return JSON.stringify({ error: 'not-found' });
    if (hit.img) {
      try { return store(await imgBlob(hit.img), name); } catch (e) { return JSON.stringify({ needClick: true }); }
    }
    if (hit.url) {
      try { return store(await fetchBlob(hit.url), hit.fname); }
      catch (e) { return JSON.stringify(hit.el ? { needClick: true } : { error: 'fetch: ' + e.message }); }
    }
    return JSON.stringify({ needClick: true });
  }

  if (phase === 'click') {
    // Capture download anchors the site fires, but only while armed (30 s): the hook stays installed for the
    // life of the page, and an unarmed capture would swallow the user's own downloads in this tab.
    if (!window.__abDlHook) {
      window.__abDlHook = true;
      const orig = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (window.__abDlArmed && Date.now() < window.__abDlArmed && this.href && (this.hasAttribute('download') || /^(blob:|data:)/.test(this.href))) {
          (window.__abDlCaptured = window.__abDlCaptured || []).push({ href: this.href, download: this.download || '' });
          return;
        }
        return orig.call(this);
      };
    }
    window.__abDlCaptured = [];
    window.__abDlTriedBtn = false;
    window.__abDlArmed = Date.now() + 30000;
    const hit = locate();
    if (!hit || !hit.el) { window.__abDlArmed = 0; return JSON.stringify({ error: 'not-found' }); }
    hit.el.scrollIntoView({ block: 'center' });
    await sleep(150);
    hit.el.click();
    return JSON.stringify({ clicked: true });
  }

  if (phase === 'harvest') {
    window.__abDlArmed = Date.now() + 15000;
    try {
      for (const cap of window.__abDlCaptured || []) {
        try { return store(await fetchBlob(cap.href), cap.download || name); } catch (e) { /* stale blob: keep looking */ }
      }
      const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')];
      const dlg = dialogs[dialogs.length - 1] || null;
      if (dlg) {
        for (const a of dlg.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          if (a.hasAttribute('download') || /^blob:/.test(href) || /download|下载/i.test(norm(a.textContent) + ' ' + (a.getAttribute('aria-label') || ''))) {
            try { return store(await fetchBlob(a.href), a.getAttribute('download') || name); } catch (e) { /* keep looking */ }
          }
        }
        const big = [...dlg.querySelectorAll('img')].filter((x) => x.naturalWidth > 24).sort((x, y) => y.naturalWidth - x.naturalWidth)[0];
        if (big) { try { return store(await imgBlob(big), name); } catch (e) { /* keep looking */ } }
        if (!window.__abDlTriedBtn) {
          const btn = [...dlg.querySelectorAll('button')].find((b) => /^(download|下载)/i.test(norm(b.getAttribute('aria-label') || b.textContent)));
          if (btn) { window.__abDlTriedBtn = true; btn.click(); await sleep(700); return JSON.stringify({ retry: true }); }
        }
        const pre = dlg.querySelector('pre');
        if (pre && norm(pre.textContent)) return store(new Blob([pre.textContent], { type: 'text/plain;charset=utf-8' }), /\.[a-z0-9]+$/i.test(name) ? name : name + '.txt');
      }
      // hark summary card whose PDF endpoint did not answer: the rendered preview text is the document.
      const hit = locate();
      if (hit && hit.card) {
        const pv = hit.card.querySelector('[data-testid="summary-preview"]');
        if (pv) {
          const tmp = document.createElement('div');
          tmp.innerHTML = pv.innerHTML.replace(/<\/(td|th)>/gi, '\t').replace(/<\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
          const text = tmp.textContent.replace(/\n{3,}/g, '\n\n').trim();
          if (text) return store(new Blob([text], { type: 'text/plain;charset=utf-8' }), /\.[a-z0-9]+$/i.test(name) ? name : name + '.txt');
        }
      }
      return JSON.stringify({ retry: true });
    } finally {
      window.__abDlArmed = 0;
    }
  }

  if (phase === 'chunk') {
    const d = window.__abDl;
    if (!d) return JSON.stringify({ error: 'gone' });
    const buf = new Uint8Array(await d.blob.slice(offset, offset + 262144).arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
    return JSON.stringify({ b64: btoa(bin), size: d.size, name: d.name, mime: d.mime, done: offset + buf.length >= d.size });
  }
  return JSON.stringify({ error: 'bad phase' });
})()
