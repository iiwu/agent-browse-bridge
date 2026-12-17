(() => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const t = n.nodeValue.trim();
          if (!t || t.length > 60) continue;
          if (!((/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(t) && !/hark\.com/.test(t)) || /#\d+$/.test(t) || (/^[^\s，。？！,.;:：]+$/.test(t) && /[A-Za-z]{3,}-[A-Za-z]{3,}/.test(t)))) continue;
          const el = n.parentElement;
          if (!el || el.closest('button, a, [role=button]')) continue;
          const r = el.getBoundingClientRect();
          if (!(r.width && r.height)) continue;
          // Message texts live inside the transcript scroller (overflow auto/scroll); the header label does not.
          let anc = el, inScroller = false;
          for (let i = 0; i < 12 && anc && anc !== document.body; i++) { const oy = getComputedStyle(anc).overflowY; if (oy === 'auto' || oy === 'scroll') { inScroller = true; break; } anc = anc.parentElement; }
          if (inScroller) continue;
          return t;
        }
        return null;
      })()