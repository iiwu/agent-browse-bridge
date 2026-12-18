(() => {
      const { base, index } = {{=nameParts_task_name}};
      const title = (r) => { const t = r.querySelector('[title]'); return t ? (t.getAttribute('title') || '').trim() : ''; };
      const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => title(r) === base);
      const r = rows[index] || rows[0]; if (!r) return 'none';
      r.scrollIntoView({ block: 'nearest' }); const b = r.getBoundingClientRect();
      const x = b.left + 30, y = b.top + 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; r.dispatchEvent(new PointerEvent('pointerup', u)); r.dispatchEvent(new MouseEvent('mouseup', u)); r.dispatchEvent(new MouseEvent('click', u));
      return 'ok';
    })()