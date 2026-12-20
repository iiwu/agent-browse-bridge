(async () => {
      {{=CHOICES}}
      // One round trip for everything a poll of the showing thread needs. Each relay eval costs ~60 ms regardless of
      // what it does, so merging url + thread name + activity + signature (5 evals) into one cuts a warm poll to a fifth.
      const url = location.href;
      let thread = '';
      const row = document.querySelector('[data-testid="hatch-thread-row"][aria-current="page"], [data-testid="hatch-thread-row"][current="page"]');
      if (row) { const t = row.querySelector('[title]'); thread = t ? (t.getAttribute('title') || '').trim() : ''; }
      // ---- activity (same as activity.js) ----
      const typing = !!document.querySelector('[data-testid="hatch-chat-typing-indicator"]');
      const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
      const chip = document.querySelector('[data-pel-impression^="status_"]');
      let chipText = chip ? (chip.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (chip && chip.parentElement) {
        const siblings = [...chip.parentElement.children].filter((e) => e !== chip);
        const name = siblings.map((e) => (e.textContent || '').trim()).find((t) => t && t.length < 40 && !/\s{2,}/.test(t));
        if (name && !chipText.startsWith(name)) chipText = (name + ' ' + chipText).replace(/\s+/g, ' ').trim();
      }
      const st = [chipText].filter(Boolean);
      let blocked = '';
      const ta = document.querySelector('textarea[aria-label="Message"]');
      if (ta) {
        const r = ta.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (top && top !== ta && !ta.contains(top) && !top.contains(ta)) {
          const card = top.closest('[role="dialog"], [aria-modal="true"], [data-testid="hatch-typing-indicator"]') || top;
          const t = (card.textContent || '').replace(/\s+/g, ' ').trim();
          if (/limit|upgrade|reset|quota|credit|out of|insufficient/i.test(t)) blocked = t.slice(0, 200);
        }
      }
      const choosing = !typing && !stop && !!openChoice();
      // ---- signature (same as the inline one) ----
      const log = document.querySelector('[role=log]');
      let sig = '';
      if (log) {
        const all = [...log.children];
        const hasRoles = all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant');
        const rows = all.filter((k) => { if (/text-center/.test(k.className || '')) return false; const tid = k.getAttribute('data-testid') || ''; if (tid === 'hatch-chat-typing-indicator' || tid === 'chat-pagination-spinner-slot') return false; const r = k.getAttribute('data-message-role'); return hasRoles ? (r === 'user' || r === 'assistant') : true; });
        const h = (str) => { let x = 2166136261; for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(36); };
        const tail = rows.slice(-3).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim()).join(String.fromCharCode(1));
        const last = rows[rows.length - 1];
        sig = rows.length + '|' + h(tail) + '|' + (last ? (last.getAttribute('data-message-id') || '') : '');
      }
      return JSON.stringify({ url, thread, activity: { text: choosing ? '等待你的选择' : (st.pop() || ''), busy: typing || stop, blocked, awaiting: choosing ? 'choice' : '' }, sig });
    })()
