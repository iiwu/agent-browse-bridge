(() => {
      const h = [...document.querySelectorAll('h1,h2,h3,h4,[role="heading"]')].find((x) => /^Archived chats/i.test(x.textContent));
      if (!h) return 'no-section';
      const { base, index } = {{=nameParts_task_name}};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const inArea = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => r.getBoundingClientRect().top > h.getBoundingClientRect().top && r.getBoundingClientRect().top < h.getBoundingClientRect().top + 400);
      const matches = inArea.filter((r) => title(r) === base);
      // The restore prompt may carry the hub's ordinal label ("Name #2") for a row whose title is the plain name.
      const alt = base.replace(/ #d+$/, '');
      if (!matches.length && alt !== base) matches.push(...inArea.filter((r) => title(r) === alt));
      const row = matches[index] || matches[0] || inArea.find((r) => (r.textContent || '').trim().startsWith(base));
      if (!row) return 'none';
      document.querySelectorAll('[data-ab-row]').forEach((x) => x.removeAttribute('data-ab-row'));
      row.setAttribute('data-ab-row', '1');
      const b = row.getBoundingClientRect(); const o = { bubbles: true, cancelable: true, clientX: b.left + 30, clientY: b.top + 2, button: 2, buttons: 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      row.dispatchEvent(new PointerEvent('pointerdown', o)); row.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; row.dispatchEvent(new PointerEvent('pointerup', u)); row.dispatchEvent(new MouseEvent('mouseup', u));
      row.dispatchEvent(new MouseEvent('contextmenu', o)); return 'ok';
    })()