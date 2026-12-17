(() => { {{=PICK_SCROLLER}}
            const content = s && (s.querySelector('._1rkfhlb4') || s); if (!content) return '';
            const rows = [...content.children].filter((r) => r.classList.contains('_1rkfhlb6') && r.querySelector('._1rkfhlbf'));
            const m = rows.length ? rows[rows.length - 1].querySelector('._1rkfhlbf') : null;
            return m ? (m.getAttribute('data-message-id') || '') : '';
          })()