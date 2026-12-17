const all = [...document.querySelectorAll('._1rkfhlb2')];
  let s = all[0];
  if (all.length > 1) { const r = all[0].getBoundingClientRect(); const el = document.elementFromPoint(Math.min(innerWidth - 5, r.left + r.width / 2), Math.min(innerHeight - 5, r.top + r.height / 2)); s = (el && el.closest('._1rkfhlb2')) || all[all.length - 1]; }