
  const isChoice = (b) => b.tagName === 'BUTTON' && !b.getAttribute('aria-label') && /(^|\s)rounded-10(\s|$)/.test(b.className || '') && /(^|\s)w-full(\s|$)/.test(b.className || '') && /items-stretch/.test(b.parentElement ? b.parentElement.className : '');
  const choiceInfo = (group) => {
    const btns = [...group.querySelectorAll('button')].filter(isChoice);
    if (!btns.length) return null;
    const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const options = btns.map((b) => norm(b.textContent));
    const picked = btns.find((b) => b.getAttribute('data-selected') === 'true');
    const pending = !picked && btns.every((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    return { messageId: group.getAttribute('data-message-id') || '', options, selected: picked ? norm(picked.textContent) : undefined, pending };
  };
  // History-loaded bubbles carry a screen-reader copy ("Assistant message: <text>" in .sr-only) and may hold nothing
  // else: take the visible text, else that copy without its label.
  const textOf = (group) => {
    const w = document.createTreeWalker(group, NodeFilter.SHOW_TEXT);
    let vis = '';
    let sr = '';
    let n;
    while ((n = w.nextNode())) {
      const p = n.parentElement;
      if (!p) continue;
      // Delivery captions under a user bubble ("Still sending", "Sent", "Failed") are status, not message text.
      if (p.closest('.text-caption-1')) continue;
      // A newline the user typed (Shift+Enter) lives in a `whitespace-pre-wrap` node and must survive; everything
      // else (indentation between tags, block gaps) is collapsed as before.
      const keepNl = !!p.closest('.whitespace-pre-wrap, pre');
      const v = keepNl ? n.nodeValue.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n') : n.nodeValue.replace(/\s+/g, ' ');
      if (p.closest('.sr-only')) sr += v; else vis += v;
    }
    const clean = (x) => x.replace(/\s+/g, ' ').trim();
    const cleanKeepNl = (x) => x.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return cleanKeepNl(vis) || clean(sr).replace(/(Assistant|User) message: /g, '');
  };
  const bubbleText = (group) => {
    const clone = group.cloneNode(true);
    for (const c of clone.querySelectorAll('[data-testid^="hatch-chat-file-card-"], button[aria-label], button')) c.remove();
    return textOf(clone);
  };
  const messageRows = () => {
    const log = document.querySelector('[role="log"]');
    const all = log ? [...log.children] : [];
    const hasRoles = all.some((k) => k.getAttribute('data-message-role') === 'user' || k.getAttribute('data-message-role') === 'assistant');
    return all.filter((k) => {
      if (/text-center/.test(k.className || '')) return false;
      const tid = k.getAttribute('data-testid') || '';
      if (tid === 'hatch-chat-typing-indicator' || tid === 'chat-pagination-spinner-slot') return false;
      const r = k.getAttribute('data-message-role');
      return hasRoles ? (r === 'user' || r === 'assistant') : true;
    });
  };
  const lastBubble = () => {
    const kids = messageRows();
    return kids[kids.length - 1] || null;
  };
  const openChoice = () => {
    const last = lastBubble();
    const info = last && last.getAttribute('data-message-role') === 'assistant' ? choiceInfo(last) : null;
    if (!info || !info.pending) return null;
    return { messageId: info.messageId, summary: bubbleText(last).slice(0, 1500), options: info.options, kind: 'choice', yesOption: info.options[0], noOption: info.options[info.options.length - 1] };
  };