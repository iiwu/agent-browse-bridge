(() => { {{=PICK_SCROLLER}}
          const card = [...document.querySelectorAll('[data-testid="summary-card"], [data-artifact-card="true"]')].find((c) => (c.querySelector('p') ? c.querySelector('p').textContent.trim() : '') === {{attachmentName}} && (!s || s.contains(c)));
          if (!card) return '';
          const row = card.closest('[data-message-id]');
          const pv = card.querySelector('[data-testid="summary-preview"]');
          let text = '';
          if (pv) { const tmp = document.createElement('div'); tmp.innerHTML = pv.innerHTML.replace(/<\/(td|th)>/gi, '\t').replace(/<\/(p|h[1-6]|li|pre|blockquote|tr|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n'); text = tmp.textContent.replace(/\n{3,}/g, '\n\n').trim(); }
          return JSON.stringify({ id: row ? row.getAttribute('data-message-id') : '', preview: text });
        })()