(() => {
          // The live-run pill ("run narration") sits above the composer: "<task>: Waiting for the build to finish".
          // Its previous label stays in the DOM with aria-hidden, so hidden subtrees are dropped before reading.
          let text = '';
          const narr0 = document.querySelector('[data-testid="run-narration"]') || document.querySelector('[data-testid="live-run-pill"]');
          if (narr0) { const narr = narr0.cloneNode(true); for (const h of narr.querySelectorAll('[aria-hidden="true"]')) h.remove(); text = narr.textContent.replace(/\s+/g, ' ').trim(); }
          // Main-chat runs show no Stop button and no live-run pill (verified 2026-12-21, incl. a ~2 min run):
          // the only busy signal is the animated "... Read" status under the last user bubble, which disappears
          // when the reply lands. Treat a trailing Read status as busy even though it reads like a receipt.
          let readBusy = false;
          if (!text) { const st = [...document.querySelectorAll('[data-testid="message-bubble"] [role="status"]')].map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean); text = st.pop() || ''; readBusy = /^(\.\.\.|\u2026)?\s*read$/i.test(text); if (readBusy) text = 'Read\u2026'; }
          const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
          let blocked = '';
          const ta = document.querySelector('[data-testid="chat-input"]');
          if (ta) {
            const r = ta.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top && top !== ta && !ta.contains(top) && !top.contains(ta)) {
              const card = top.closest('[data-corner-path], [role="dialog"], [aria-modal="true"]') || top;
              const t = (card.textContent || '').replace(/\s+/g, ' ').trim();
              if (/limit|upgrade|reset|quota|credits|out of/i.test(t)) blocked = t.slice(0, 200);
            }
          }
          const asking = [...document.querySelectorAll('[data-entry-kind="ask"], [data-entry-kind="window"]')].some((row) => [...row.querySelectorAll('button')].some((b) => !b.disabled && (b.getAttribute('aria-label') || b.textContent || '').trim()));
          return JSON.stringify({ text: text.slice(0, 160), busy: !!text || stop || readBusy, blocked, awaiting: asking ? 'approval' : '' });
        })()