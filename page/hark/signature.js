(() => { {{=PICK_SCROLLER}}
            if (!s) return '';
            const content = s.querySelector('._1rkfhlb4') || s;
            const rows = [...content.children].filter((r) => r.classList.contains('_1rkfhlb6') && r.querySelector('._1rkfhlbf'));
            const h = (str) => { let x = 2166136261; for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; } return x.toString(36); };
            const tail = rows.slice(-3).map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim()).join('\u0001');
            const last = rows[rows.length - 1];
            return rows.length + '|' + h(tail) + '|' + (last ? (last.getAttribute('data-message-id') || '') : '');
          })()