(async () => {
          {{=CHOICES}}
          {{=RICH}}
          // Right after a navigation the thread is still loading (muse takes ~2 s to mount the log and its rows):
          // wait up to ~5 s for the log AND at least one message row, so a loading page is never read as "empty".
          let log = null;
          for (let w = 0; w < 50; w++) { log = document.querySelector('[role=log]'); if (log && log.querySelector('[data-message-role]')) break; await new Promise((res) => setTimeout(res, 100)); }
          if (!log) return JSON.stringify({ messages: [], error: 'transcript not found' });
          const ACTIONS = new Set(['React', 'Reply', 'More options', 'Copy response', 'Copy', 'Edit', 'Retry', 'Stop generating', 'Stop']);
          const __all = [...log.children];
          // muse keeps a strict virtual window (~8 bubbles mounted at a time; scrolling away unmounts them). So we
          // cannot "render everything then read": visit each row ONCE ever, and at the moment it is mounted capture its
          // rendered HTML into a page-side cache keyed by message id. Reads use the cache and fall back to the sr-only
          // raw text for rows never captured. Survives in-SPA navigation; a reload starts it over.
          const bubbleOf = (k) => k.querySelector('[class*="hatch-chat-groupable-bubble"]');
          const idOf = (k) => k.getAttribute('data-message-id') || '';
          const isMsg = (k) => k.getAttribute('data-message-role') === 'assistant' || k.getAttribute('data-message-role') === 'user';
          if (!window.__abHtml) window.__abHtml = new Map();
          const htmlCache = window.__abHtml;
          const capture = (k) => {
            const b = bubbleOf(k); if (!b) return false;
            const tmp = document.createElement('div'); tmp.innerHTML = b.innerHTML; tmp.querySelectorAll('.sr-only').forEach((x) => x.remove());
            htmlCache.set(idOf(k), tmp.innerHTML); return true;
          };
          for (const k of __all) if (isMsg(k) && idOf(k) && !htmlCache.has(idOf(k))) capture(k);
          const todo = __all.filter((k) => isMsg(k) && idOf(k) && !htmlCache.has(idOf(k))).reverse();
          if (todo.length) {
            const scroller = (() => { let e = log; while (e && e !== document.body) { const o = getComputedStyle(e).overflowY; if (o === 'auto' || o === 'scroll') return e; e = e.parentElement; } return document.scrollingElement; })();
            const where = scroller ? scroller.scrollTop : null;
            const deadline = Date.now() + 1500;
            for (const r of todo) {
              if (Date.now() > deadline) break;
              r.scrollIntoView({ block: 'center' });
              for (let w = 0; w < 12 && !bubbleOf(r); w++) await new Promise((res) => setTimeout(res, 40));
              capture(r);
            }
            if (scroller) scroller.scrollTop = where !== null ? where : scroller.scrollHeight;
          }
          const __hasRoles = __all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant');
          let time = ''; const msgs = [];
          for (const el of __all) {
            if (/text-center/.test(el.className || '')) { time = (el.textContent || '').replace(/\s+/g, ' ').trim(); continue; }
            // The typing indicator is a transient child of the log, not a message.
            if (el.getAttribute('data-testid') === 'hatch-chat-typing-indicator') continue;
            // Non-message slots (e.g. the pagination error box) carry no role once roles are in use.
            if (__hasRoles && el.getAttribute('data-message-role') !== 'user' && el.getAttribute('data-message-role') !== 'assistant') continue;
            // Role comes from the message group's data-message-role; older layouts only had a "You:" label on user bubbles.
            const user = el.getAttribute('data-message-role') ? el.getAttribute('data-message-role') === 'user' : /(^|s)You:/.test(el.textContent || '');
            // Message text without the file cards (their name/preview text is not part of the message).
            const clone = el.cloneNode(true);
            for (const c of clone.querySelectorAll('[data-testid^="hatch-chat-file-card-"], button[aria-label], button')) c.remove();
            let text = textOf(clone).replace(/^You:\s*/, '');
            // Rendered markdown (assistant replies): keep it as sanitized HTML so the console shows the formatting;
            // the plain-text copy then keeps paragraph and list breaks instead of one run-on line.
            let html = '';
            if (!user) { const cached = el.getAttribute('data-message-id') ? htmlCache.get(el.getAttribute('data-message-id')) : null; const root = cached ? (() => { const d = document.createElement('div'); d.innerHTML = cached; return richRoot(d) || d.firstElementChild; })() : richRoot(el.querySelector('[class*="hatch-chat-groupable-bubble"]')); if (root) { const tmp = document.createElement('div'); tmp.innerHTML = root.innerHTML; html = sanitize(tmp); text = htmlToText(html); } }
            // Choices the agent offered at the end of this reply: still open, or already answered (selected).
            const info = el.getAttribute('data-message-role') === 'assistant' ? choiceInfo(el) : null;
            const approval = info && info.messageId ? { messageId: info.messageId, summary: text.slice(0, 1500), options: info.options, selected: info.selected, kind: 'choice', yesOption: info.options[0], noOption: info.options[info.options.length - 1] } : undefined;
            const attachments = [];
            const seen = new Set();
            const push = (a) => { if (a.name && !seen.has(a.name)) { seen.add(a.name); attachments.push(a); } };
            for (const a of el.querySelectorAll('a[href]')) { const h = a.getAttribute('href') || ''; if (/^https?:/.test(h)) push({ name: (a.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80) || h, kind: 'link', href: h }); }
            // Agent file cards: [data-testid^=hatch-chat-file-card-<hex path>], name in a [title] span.
            for (const c of el.querySelectorAll('[data-testid^="hatch-chat-file-card-"]')) { const t = c.querySelector('[title]'); push({ name: t ? t.getAttribute('title') : (c.textContent || '').trim().slice(-40), kind: 'card' }); }
            // User upload cards: button[aria-label="<name>, <kind>"].
            for (const b of el.querySelectorAll('button[aria-label]')) { const al = b.getAttribute('aria-label') || ''; const m = /^(.+),\s*\S+$/.exec(al); if (m && /hatch-chat-groupable-bubble/.test(b.className || '')) push({ name: m[1].trim(), kind: 'card' }); }
            // Images: muse renders generated pictures as blob: URLs (page-local, useless outside the page) and hosted
            // ones as http(s) (the console's <img> would fetch them without muse's cookies). Either way we ship a
            // data: thumbnail drawn on a canvas, so the console always has pixels. Collected here, awaited below.
            const imgs = [...el.querySelectorAll('img')].filter((im) => /^(blob:|https?:|data:)/.test(im.getAttribute('src') || '') && im.naturalWidth > 24);
            const msg = { role: user ? 'user' : 'assistant', text, html, time, date: '', attachments, approval };
            for (const im of imgs) push({ name: im.getAttribute('alt') || 'image', kind: 'image', href: im.getAttribute('src'), _img: im });
            msgs.push(msg);
          }
          // blob:/http: images -> data: thumbnails (max 480 px wide). A failure leaves the original href in place.
          for (const m of msgs) {
            for (const a of (m.attachments || [])) {
              if (a.kind !== 'image' || !a._img) continue;
              try {
                const im = a._img; const w = Math.min(480, im.naturalWidth); const h = Math.max(1, Math.round(w * im.naturalHeight / im.naturalWidth));
                const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(im, 0, 0, w, h);
                a.thumb = c.toDataURL('image/jpeg', 0.82);
              } catch (e) { /* tainted canvas or decode failure: keep href */ }
              delete a._img;
            }
          }
          return JSON.stringify({ messages: msgs });
        })()