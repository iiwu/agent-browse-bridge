(() => {
      const panel = document.querySelector('[data-testid="hatch-side-chats-panel-content"]') || document;
      const rows = [...panel.querySelectorAll('[data-testid="hatch-thread-row"]')].map(r => ({
        title: (r.querySelector('[title]')?.getAttribute('title') || '').trim(),
        active: r.getAttribute('aria-current') === 'page'
      }));
      const empty = [...panel.querySelectorAll('[data-slot="null-state"] h3, [data-slot="null-state"] [role="heading"]')]
        .some(h => h.textContent.trim() === 'Start a side chat');
      const filtered = !!panel.querySelector('input[type="search"]')?.value.trim();
      return JSON.stringify({ url: location.href, rows, empty, filtered });
    })()