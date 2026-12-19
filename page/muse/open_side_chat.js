(() => {
      const { base, index } = {{=nameParts_task_name}};
      // Row name: the [title] attribute, else the row's own text (right after a reload the attribute can lag behind
      // the text on some muse builds, which made every never-opened side chat "not found").
      const title = (r) => { const t = r.querySelector('[title]'); const a = t ? (t.getAttribute('title') || '').trim() : ''; if (a) return a; return (r.textContent || '').replace(/\s+/g, ' ').trim(); };
      const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')].filter((r) => title(r) === base);
      const r = rows[index] || rows[0]; if (!r) return 'none';
      r.scrollIntoView({ block: 'nearest' }); const b = r.getBoundingClientRect();
      const x = b.left + 30, y = b.top + 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; r.dispatchEvent(new PointerEvent('pointerup', u)); r.dispatchEvent(new MouseEvent('mouseup', u)); r.dispatchEvent(new MouseEvent('click', u));
      return 'ok';
    })()