(() => {
          // Project pages keep several transcript panes mounted (main chat + other projects) with identical
          // rectangles; the active one is whatever is hit at the centre of that rectangle.
          const pickScroller = () => {
            const all = [...document.querySelectorAll('._1rkfhlb2')];
            if (all.length <= 1) return all[0] || null;
            const r = all[0].getBoundingClientRect();
            const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2));
            return (el && el.closest('._1rkfhlb2')) || all[all.length - 1];
          };
          const scroller = pickScroller();
          const content = scroller && (scroller.querySelector('._1rkfhlb4') || scroller);
          if (!content) return JSON.stringify({ messages: [], error: 'transcript not found' });
          // Role: user bubbles are right-aligned (the text block hugs the right edge); assistant text is left-aligned.
          const isUser = (bubble, el) => {
            if (!el) return false;
            const al = (getComputedStyle(el).textAlign || '').toLowerCase();
            if (al === 'right' || al === 'end') return true;
            const rb = bubble.getBoundingClientRect(), re = el.getBoundingClientRect();
            return (rb.right - re.right) < 4 && (re.left - rb.left) > 4;
          };
          // Timestamp markup is <span>Nov 21</span><span>1:49 PM</span> (concatenated text is ambiguous: "Nov 211:49 PM").
          const parseTs = (el) => {
            if (!el) return {};
            const iso = el.getAttribute('datetime') || '';
            const parts = [...el.querySelectorAll('span')].map(x => (x.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
            if (parts.length >= 2) return { date: parts[0], time: parts[parts.length - 1], iso };
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
            const m = /^(\d{1,2}:\d{2} [AP]PM)$/.exec(t);
            return m ? { time: m[1], iso } : t ? { time: t, iso } : {};
          };
          const msgs = []; let date = '';
          for (const row of content.children) {
            if (!row.classList.contains('_1rkfhlb6')) continue;
            const msgEl = row.querySelector('._1rkfhlbf');
            if (!msgEl) continue;
            const first = row.firstElementChild;
            if (first && first !== msgEl && row.children.length > 1) { const d = (first.textContent || '').replace(/\s+/g, ' ').trim(); if (/^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|^[A-Z][a-z]{2} \d{1,2}$/.test(d)) date = d; }
            const bubble = msgEl.querySelector('[data-testid="message-bubble"]');
            const textEl = msgEl.querySelector('[data-testid="message-text"]');
            const tsEl = msgEl.querySelector('[data-testid="message-hover-timestamp"]');
            const ts = parseTs(tsEl);
            const attachments = [];
            for (const b of msgEl.querySelectorAll('button')) { const l = (b.getAttribute('aria-label') || b.textContent || '').trim(); const mm = /^Open preview for (.+)$/.exec(l); if (mm) attachments.push({ name: mm[1], kind: 'file' }); }
            // Links stay in the message itself (see html below), as hark shows them; no separate link row.
            // Summary cards (artifact: title + markdown preview) carry no message-text; the preview is the message.
            // Summary cards (artifact: title + markdown preview) carry no message-text; the preview is the message.
            // Its rendered markdown is kept as sanitized HTML (whitelisted tags only) so the console can show it formatted.
            let summaryText = '';
            let summaryHtml = '';
            let cardTitle = '';
            const drop = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'NOSCRIPT', 'SVG', 'MATH', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'IMG']);
            const allow = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'STRONG', 'EM', 'B', 'I', 'U', 'S', 'DEL', 'CODE', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'A', 'SPAN']);
            const sanitize = (root) => {
              const walk = (el) => {
                for (const child of Array.from(el.children)) {
                  if (drop.has(child.tagName)) { child.remove(); continue; }
                  if (!allow.has(child.tagName)) { child.replaceWith(...Array.from(child.childNodes)); walk(el); return; }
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
            // Table cards ("16 封未读邮件"): the body is a CSS grid of spans, not a <table>; rebuild one so the
            // console shows rows and columns. Cells carry data-column, in row-major order; the column count is in the
            // grid's style (--x: repeat(N, auto)); the first row is the header.
            const tableCardHtml = (card) => {
              const grid = card.querySelector('[data-testid="table-grid"]');
              if (!grid) return '';
              const cells = [...grid.querySelectorAll('[data-column]')];
              if (!cells.length) return '';
              const ncols = Math.max(...cells.map((c) => Number(c.getAttribute('data-column')))) + 1;
              const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
              const cap = esc((card.querySelector('[data-testid="card-title-stack"]') ? card.querySelector('[data-testid="card-title-stack"]').textContent : '').trim());
              const rows = []; let row = [];
              for (const cell of cells) { row.push('<td>' + esc((cell.textContent || '').replace(/\s+/g, ' ').trim()) + '</td>'); if (row.length === ncols) { rows.push(row); row = []; } }
              if (row.length) rows.push(row);
              const head = rows.length > 1 ? '<thead><tr>' + rows.shift().map((c) => c.replace('<td>', '<th>').replace('</td>', '</th>')).join('') + '</tr></thead>' : '';
              return (cap ? '<p><strong>' + cap + '</strong></p>' : '') + '<table>' + head + '<tbody>' + rows.map((r) => '<tr>' + r.join('') + '</tr>').join('') + '</tbody></table>';
            };
            for (const c of msgEl.querySelectorAll('[data-testid="summary-card"], [data-artifact-card="true"]')) {
              const title = (c.querySelector('[data-testid="card-title-stack"]') ? c.querySelector('[data-testid="card-title-stack"]').textContent : c.querySelector('p') ? c.querySelector('p').textContent : '').trim();
              const tc = c.matches('[data-testid="table-card"]') ? c : c.querySelector('[data-testid="table-card"]');
              if (tc) {
                const tmp = document.createElement('div'); tmp.innerHTML = tableCardHtml(tc);
                summaryHtml = sanitize(tmp);
                const txt = document.createElement('div'); txt.innerHTML = summaryHtml;
                summaryText = txt.innerHTML.replace(/<\/(t[dh])>/gi, '\t').replace(/<\/tr>/gi, '\n').replace(/<\/(p|h[1-6]|li|pre|blockquote|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
                const holder = document.createElement('div'); holder.innerHTML = summaryText; summaryText = holder.textContent.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
              }
              const pv = c.querySelector('[data-testid="summary-preview"]');
              if (!cardTitle && pv) { const h = pv.querySelector('h1, h2, h3'); if (h) cardTitle = (h.textContent || '').replace(/\s+/g, ' ').trim(); }
              if (pv) {
                const tmp = document.createElement('div'); tmp.innerHTML = pv.innerHTML;
                summaryHtml = sanitize(tmp);
                const txt = document.createElement('div'); txt.innerHTML = summaryHtml;
                summaryText = txt.innerHTML.replace(/<\/(td|th)>/gi, '\t').replace(/<\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
                const holder = document.createElement('div'); holder.innerHTML = summaryText; summaryText = holder.textContent.replace(/\n{3,}/g, '\n\n').trim();
              }
              if (!cardTitle) cardTitle = title;
              attachments.push({ name: title, kind: 'card', href: '/api/messages/' + (msgEl.getAttribute('data-message-id') || '') + '/pdf' });
            }
            // "ask" rows are authorization requests: the row text is the question, its buttons the answers.
            let approval;
            if (msgEl.getAttribute('data-entry-kind') === 'ask' || msgEl.getAttribute('data-entry-kind') === 'window') {
              const btns = [...msgEl.querySelectorAll('button')].filter((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
              const clone = msgEl.cloneNode(true);
              for (const b of clone.querySelectorAll('button, svg')) b.remove();
              const labels = btns.map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim());
              approval = { messageId: msgEl.getAttribute('data-message-id') || '', summary: (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300), options: labels, kind: 'approval', yesOption: labels.find((l) => /allow|approve|accept|yes|同意|允许|批准/i.test(l)), noOption: labels.find((l) => /deny|decline|reject|no|拒绝|不同意/i.test(l)) };
              if (!approval.options.length) approval = undefined;
            }
            const probe = textEl || msgEl.querySelector('button, a');
            const user = !approval && isUser(bubble || msgEl, probe);
            // message-text is rendered markdown (P / A / CODE …): ship it as sanitized html so links are clickable in
            // the console; text stays the plain-text rendering for notifications and the IM channels.
            let textHtml;
            if (textEl) { const tmp = document.createElement('div'); tmp.innerHTML = textEl.innerHTML; textHtml = sanitize(tmp); }
            msgs.push({ role: user ? 'user' : 'assistant', text: textEl ? textEl.textContent.trim() : (approval ? approval.summary || '请求授权' : summaryText), html: textHtml || (textEl || !summaryHtml ? undefined : summaryHtml), time: ts.time || '', date: date || ts.date || '', epoch: ts.iso ? Date.parse(ts.iso) : undefined, attachments, approval, kind: (!textEl && summaryHtml) ? 'card' : undefined, title: (!textEl && summaryHtml && cardTitle) ? cardTitle : undefined, mid: (bubble && bubble.getAttribute('data-bubble-id')) || '' });
          }
          return JSON.stringify({ messages: msgs });
        })()