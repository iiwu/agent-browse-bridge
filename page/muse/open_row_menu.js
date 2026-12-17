(() => {
      const r = document.querySelector('[data-ab-row="1"]'); if (!r) return 'no';
      r.scrollIntoView({ block: 'nearest' });
      const b = r.getBoundingClientRect(); const x = b.left + 30, y = b.top + 2;
      const o = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2, buttons: 2, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      r.dispatchEvent(new PointerEvent('pointerdown', o)); r.dispatchEvent(new MouseEvent('mousedown', o));
      const u = { ...o, buttons: 0 }; r.dispatchEvent(new PointerEvent('pointerup', u)); r.dispatchEvent(new MouseEvent('mouseup', u));
      r.dispatchEvent(new MouseEvent('contextmenu', o)); return 'ok';
    })()