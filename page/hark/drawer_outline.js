(() => {
        const b = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === 'New project');
        if (!b) return false;
        const r = b.getBoundingClientRect(); const cs = getComputedStyle(b);
        return !!(r.width && r.height && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && cs.visibility === 'visible' && cs.opacity !== '0' && cs.pointerEvents !== 'none');
      })()