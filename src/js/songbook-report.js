// Remote labels go through textContent, including API-provided titles.
export function syncDialog(title, lines, buttons) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-overlay songbook-report';
    dialog.setAttribute('aria-label', title);
    // Keep the shared confirmation layout without taking over its active handlers.
    const box = document.querySelector('#confirm-modal .confirm-box').cloneNode(true);
    box.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    box.querySelector('h3').textContent = title;
    box.querySelector('p').textContent = lines.join('\n');
    const close = box.querySelector('.close-btn');
    close.setAttribute('aria-label', '닫기');
    close.onclick = () => dialog.close('');

    const footer = box.querySelector('.modal-footer');
    footer.replaceChildren();
    if (buttons.length > 2) box.classList.add('multiple-choices');
    for (const [value, label] of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = value && buttons.length === 2 ? 'primary-btn' : 'secondary-btn';
      button.textContent = label;
      button.onclick = () => dialog.close(value);
      if (value) footer.append(button);
      else {
        button.autofocus = true;
        footer.prepend(button);
      }
    }
    dialog.append(box);
    dialog.onclick = event => {
      if (event.target === dialog) dialog.close('');
    };
    dialog.onkeydown = event => {
      if (event.key === 'Escape') event.stopPropagation();
    };
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue || '');
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
