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
            htmlCache.delete(idOf(k)); htmlCache.set(idOf(k), tmp.innerHTML);
            // LRU cap: a long-lived tab visiting many threads must not accumulate every bubble forever.
            // 400 messages is far beyond one transcript window; evicted rows fall back to sr-only text.
            while (htmlCache.size > 400) htmlCache.delete(htmlCache.keys().next().value);
            return true;
          };
          // Mounted rows whose html is still growing (a streaming reply) get one more chance before we read.
          if (!window.__abSettle) window.__abSettle = new WeakMap();
          const settle = async () => {
            for (let round = 0; round < 3; round++) {
              let grew = false;
              for (const k of __all) {
                if (!isMsg(k) || !idOf(k) || !bubbleOf(k)) continue;
                const len = bubbleOf(k).innerHTML.length; const prev = window.__abSettle.get(k);
                if (prev !== undefined && prev !== len) grew = true;
                window.__abSettle.set(k, len);
              }
              if (!grew) return;
              await new Promise((res) => setTimeout(res, 120));
            }
          };
          await settle();
          for (const k of __all) if (isMsg(k) && idOf(k) && bubbleOf(k)) capture(k);
          // Rows mounted right now are fully rendered (muse mounts ~8 at a time, the newest at the bottom): always
          // re-capture them, so a long reply that was still streaming when first cached does not stay truncated.
          // The cache is only the fallback for rows that are not mounted any more.
          const findScroller = () => { let e = log; while (e && e !== document.body) { const o = getComputedStyle(e).overflowY; if (o === 'auto' || o === 'scroll') return e; e = e.parentElement; } return document.scrollingElement; };
          const todo = __all.filter((k) => isMsg(k) && idOf(k) && !htmlCache.has(idOf(k))).reverse();
          if (todo.length) {
            const scroller = findScroller();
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
          // __all is a snapshot taken before the scroll pass; muse unmounts and re-mounts rows while we scroll, so
          // the same message id can be in it twice as two different nodes. Keep the first occurrence of each id.
          const __seenIds = new Set();
          const __clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
          // Reactions / reply-quote extraction is deliberately conservative and 待实机验证 (no live muse row with a
          // reaction or quote was available to confirm selectors): only elements whose aria-label explicitly says
          // reaction/reacted (never the bare "React" action button, never "React with …" picker triggers) or whose
          // data-testid has a reaction segment. Anything else is left alone rather than guessed at.
          const reactionsOf = (el) => {
            const out = []; const seen = new Set();
            const push = (s) => { s = __clean(s).slice(0, 64); if (s && !seen.has(s) && out.length < 12) { seen.add(s); out.push(s); } };
            for (const n of el.querySelectorAll('[aria-label]')) {
              const al = n.getAttribute('aria-label') || '';
              if (!/reaction|reacted/i.test(al)) continue;
              if (/^(add\s+)?reactions?$/i.test(__clean(al)) || /^react\b/i.test(__clean(al))) continue;
              push(__clean(n.textContent) || al);
            }
            for (const n of el.querySelectorAll('[data-testid]')) {
              const tid = n.getAttribute('data-testid') || '';
              if (!/(^|[-_])reactions?([-_]|$)/i.test(tid)) continue;
              if (n.querySelector('[aria-label*="reaction" i], [aria-label*="reacted" i]')) continue; // chips already read above
              push(n.textContent);
            }
            return out;
          };
          // Quoted/replied-to summary, same conservative rule: explicit "replying to / in reply to / quoted" wording
          // in an aria-label or a reply-to/quoted/quote testid segment. The bare "Reply" action never matches.
          const replyOf = (el) => {
            for (const n of el.querySelectorAll('[aria-label], [data-testid]')) {
              const al = n.getAttribute('aria-label') || '';
              const tid = n.getAttribute('data-testid') || '';
              if (!/replying to|in reply to|quoted/i.test(al) && !/(^|[-_])(reply-to|quoted|quote)([-_]|$)/i.test(tid)) continue;
              const t = __clean(n.textContent) || __clean(al.replace(/^(replying to|in reply to)[:\s]*/i, ''));
              if (t.length >= 2 && !/^reply$/i.test(t)) return t.slice(0, 300);
            }
            return undefined;
          };
          // Non-text cards (widget/letter/space): an explicit iframe or widget/letter/space testid segment, or a
          // large mounted bubble with almost no text and no media/file cards. Substantial text alongside an embed
          // stays an ordinary message (the sanitizer already drops the iframe from html) so nothing is hidden.
          const widgetOf = (el, text, hasMedia) => {
            let explicit = null;
            for (const n of el.querySelectorAll('iframe, [data-testid]')) {
              const tid = n.getAttribute('data-testid') || '';
              if (n.tagName === 'IFRAME' || /(^|[-_])(widget|letter|space)([-_]|$)/i.test(tid)) { explicit = n; break; }
            }
            const bubble = bubbleOf(el);
            const r = bubble ? bubble.getBoundingClientRect() : null;
            const big = !!(r && r.height >= 120 && r.width >= 200);
            if (!explicit && !(big && text.length < 20 && !hasMedia)) return null;
            if (explicit && text.length >= 400) return null;
            const heading = el.querySelector('h1, h2, h3');
            const cands = [explicit && explicit.getAttribute('aria-label'), explicit && explicit.getAttribute('title'), heading && heading.textContent, (text || '').split('\n')[0]];
            let title = '';
            for (const c of cands) { const t = __clean(c); if (t.length >= 2 && t.length <= 120 && !ACTIONS.has(t)) { title = t; break; } }
            return { title: title || '交互卡片' };
          };
          for (const el of __all) {
            if (/text-center/.test(el.className || '')) { time = (el.textContent || '').replace(/\s+/g, ' ').trim(); continue; }
            const __id = idOf(el);
            if (__id) { if (__seenIds.has(__id)) continue; __seenIds.add(__id); }
            // The typing indicator is a transient child of the log, not a message.
            if (el.getAttribute('data-testid') === 'hatch-chat-typing-indicator') continue;
            // Non-message slots (e.g. the pagination error box) carry no role once roles are in use.
            if (__hasRoles && el.getAttribute('data-message-role') !== 'user' && el.getAttribute('data-message-role') !== 'assistant') continue;
            // Role comes from the message group's data-message-role; older layouts only had a "You:" label on user bubbles.
            const user = el.getAttribute('data-message-role') ? el.getAttribute('data-message-role') === 'user' : /(^|s)You:/.test(el.textContent || '');
            // Message text without the file cards (their name/preview text is not part of the message).
            const clone = el.cloneNode(true);
            // Reaction chips / quote blocks ship as their own fields (below), not as part of the message text.
            for (const c of clone.querySelectorAll('[data-testid^="hatch-chat-file-card-"], button[aria-label], button, [aria-label*="reaction" i], [aria-label*="reacted" i], [data-testid*="reply-to" i], [data-testid*="quoted" i]')) c.remove();
            let text = textOf(clone).replace(/^You:\s*/, '');
            // Rendered markdown (assistant replies): keep it as sanitized HTML so the console shows the formatting;
            // the plain-text copy then keeps paragraph and list breaks instead of one run-on line.
            let html = '';
            if (!user) { const cached = el.getAttribute('data-message-id') ? htmlCache.get(el.getAttribute('data-message-id')) : null; const root = cached ? (() => { const d = document.createElement('div'); d.innerHTML = cached; return richRoot(d) || d.firstElementChild; })() : richRoot(el.querySelector('[class*="hatch-chat-groupable-bubble"]')); if (root) { const sc = sanitizeCached(root.innerHTML); html = sc.html; text = sc.text; } }
            // Choices the agent offered at the end of this reply: still open, or already answered (selected).
            const info = el.getAttribute('data-message-role') === 'assistant' ? choiceInfo(el) : null;
            const approval = info && info.messageId ? { messageId: info.messageId, summary: text.slice(0, 1500), options: info.options, selected: info.selected, kind: 'choice', yesOption: info.options[0], noOption: info.options[info.options.length - 1] } : undefined;
            const attachments = [];
            const seen = new Set();
            const push = (a) => { if (a.name && !seen.has(a.name)) { seen.add(a.name); attachments.push(a); } };
            // Links are NOT attachments: the bubble's sanitized html already has them as clickable <a>, exactly like
            // muse shows them inline. Listing them again below the message (the old `kind: 'link'` row) was noise.
            // Agent file cards: [data-testid^=hatch-chat-file-card-<hex path>], name in a [title] span.
            for (const c of el.querySelectorAll('[data-testid^="hatch-chat-file-card-"]')) { const t = c.querySelector('[title]'); push({ name: t ? t.getAttribute('title') : (c.textContent || '').trim().slice(-40), kind: 'card' }); }
            // User upload cards: button[aria-label="<name>, <kind>"].
            for (const b of el.querySelectorAll('button[aria-label]')) { const al = b.getAttribute('aria-label') || ''; const m = /^(.+),\s*\S+$/.exec(al); if (m && /hatch-chat-groupable-bubble/.test(b.className || '')) push({ name: m[1].trim(), kind: 'card' }); }
            // Images: muse renders generated pictures as blob: URLs (page-local, useless outside the page) and hosted
            // ones as http(s) (the console's <img> would fetch them without muse's cookies). Either way we ship a
            // data: thumbnail drawn on a canvas, so the console always has pixels. Collected here, awaited below.
            const imgs = [...el.querySelectorAll('img')].filter((im) => /^(blob:|https?:|data:)/.test(im.getAttribute('src') || '') && im.naturalWidth > 24);
            // mid = muse's own data-message-id: the stable identity of this message (the content hash used as a
            // fallback changes whenever a half-rendered bubble is re-read, which defeated the console's de-dup).
            const reactions = reactionsOf(el);
            const replyTo = replyOf(el);
            const widget = approval ? null : widgetOf(el, text, imgs.length > 0 || attachments.length > 0);
            const msg = { role: user ? 'user' : 'assistant', text: widget && !text ? widget.title : text, html: widget ? '' : html, time, date: '', attachments, approval, mid: idOf(el) || '', kind: widget ? 'widget' : undefined, title: widget ? widget.title : undefined, reactions: reactions.length ? reactions : undefined, replyTo };
            for (const im of imgs) push({ name: im.getAttribute('alt') || 'image', kind: 'image', href: im.getAttribute('src'), _img: im });
            msgs.push(msg);
          }
          // blob:/http: images -> data: thumbnails (max 480 px wide). A failure leaves the original href in place.
          for (const m of msgs) {
            for (const a of (m.attachments || [])) {
              if (a.kind !== 'image' || !a._img) continue;
              const thumb = thumbOf(a._img); // cached by src (see _rich.js); '' = tainted/not decoded, keep href
              if (thumb) a.thumb = thumb;
              delete a._img;
            }
          }
          // Scroller geometry for the hub's has-more-older estimate (adapter layer); measured after the capture
          // scroll pass restored the original position.
          const __sc = findScroller();
          return JSON.stringify({ messages: msgs, scrollTop: __sc ? __sc.scrollTop : 0, scrollHeight: __sc ? __sc.scrollHeight : 0, clientHeight: __sc ? __sc.clientHeight : 0 });
        })()