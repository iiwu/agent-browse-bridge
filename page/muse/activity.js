(() => {
          {{=CHOICES}}
          const typing = !!document.querySelector('[data-testid="hatch-chat-typing-indicator"]');
          const stop = [...document.querySelectorAll('button')].some((b) => /^(stop|cancel)/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
          // Status chip: <div data-pel-impression="status_*"><span class="text-caption-2">[icon] is working|is warming up|is thinking…</span></div>,
      // with the agent name in a sibling: "豆包 is working". Vanishes when idle. (The [role=status] slots are empty
      // screen-reader placeholders on current muse builds — reading them alone showed no status at all.)
      const chip = document.querySelector('[data-pel-impression^="status_"]');
      let chipText = chip ? (chip.textContent || '').replace(/\s+/g, ' ').trim() : '';
      if (chip && chip.parentElement) {
        const siblings = [...chip.parentElement.children].filter((e) => e !== chip);
        const name = siblings.map((e) => (e.textContent || '').trim()).find((t) => t && t.length < 40 && !/\s{2,}/.test(t));
        if (name && !chipText.startsWith(name)) chipText = (name + ' ' + chipText).replace(/\s+/g, ' ').trim();
      }
      const st = [...document.querySelectorAll('[role="status"]')].filter((e) => e.getAttribute('data-hatch-connection-status-announcer') !== 'true').map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => t && !/^loading (side chats|options|attachment|formatted message)/i.test(t));
      if (chipText) st.push(chipText);
          let blocked = '';
          const ta = document.querySelector('textarea[aria-label="Message"]');
          if (ta) {
            const r = ta.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (top && top !== ta && !ta.contains(top) && !top.contains(ta)) {
              const card = top.closest('[role="dialog"], [aria-modal="true"], [data-testid="hatch-typing-indicator"]') || top;
              const t = (card.textContent || '').replace(/\s+/g, ' ').trim();
              if (/limit|upgrade|reset|quota|credit|out of|insufficient/i.test(t)) blocked = t.slice(0, 200);
            }
          }
          const choosing = !typing && !stop && !!openChoice();
          return JSON.stringify({ text: choosing ? '等待你的选择' : (st.pop() || ''), busy: typing || stop, blocked, awaiting: choosing ? 'choice' : '' });
        })()