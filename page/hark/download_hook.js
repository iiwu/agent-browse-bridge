(() => { {{=PICK_SCROLLER}}
        const label = 'Open preview for ' + {{=attachmentName}};
        const btn = [...s.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.textContent || '').trim() === label);
        if (!btn) return 'not-found';
        btn.scrollIntoView({ block: 'center' });
        btn.click();
        return 'clicked';
      })()