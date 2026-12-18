(() => {
      const { base, index, ordinal } = {{=parts}};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const visible = (r) => { r.scrollIntoView({ block: 'nearest' }); const b = r.getBoundingClientRect(); if (!b.width || !b.height) return false; const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!top && (top === r || r.contains(top) || top.contains(r)); };
      const panel = document.querySelector('[data-testid="hatch-side-chats-panel-content"]');
      const scoped = panel ? [...panel.querySelectorAll('[data-testid="hatch-thread-row"]')] : [];
      const rows = [...scoped, ...[...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => !scoped.includes(r))];
      const nth = rows.filter((r) => title(r) === base);
      const active = rows.find((r) => r.getAttribute('aria-current') === 'page' && title(r) === base);
      let row = null;
      if (!ordinal) row = nth[0] || rows.find((r) => title(r) === base) || null;
      else if (active) row = active;
      else if (nth.length === 1) row = nth[0];
      else return 'ambiguous';
      if (row && !visible(row)) row = nth.find(visible) || row;
      if (!row && !ordinal) { const m = /^(.*) #\d+$/.exec(base); if (m) row = rows.find((r) => r.getAttribute('aria-current') === 'page' && title(r) === m[1]) || null; }
      if (!row) row = rows.find((r) => title(r) === base) || rows.find((r) => (r.textContent || '').trim().startsWith(base));
      if (!row) return 'none';
      document.querySelectorAll('[data-ab-row]').forEach((x) => x.removeAttribute('data-ab-row'));
      row.setAttribute('data-ab-row', '1');
      return row.textContent.replace(/\s+/g, ' ').trim().slice(0, 60);
    })()