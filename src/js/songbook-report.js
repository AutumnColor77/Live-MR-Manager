// Remote labels go through textContent, including API-provided titles.
export function syncDialog(title, lines, buttons) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal-content songbook-report';
    const heading = document.createElement('h3');
    heading.textContent = title;
    dialog.append(heading);
    const content = document.createElement('div');
    for (const line of lines) {
      const row = document.createElement('p');
      row.textContent = line;
      content.append(row);
    }
    const footer = document.createElement('div');
    footer.className = 'songbook-report-actions';
    for (const [value, label] of buttons) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = value ? 'btn-primary' : 'btn-secondary';
      button.textContent = label;
      button.onclick = () => dialog.close(value);
      footer.append(button);
    }
    dialog.append(content, footer);
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue || '');
    };
    document.body.append(dialog);
    dialog.showModal();
    footer.lastElementChild?.focus();
  });
}
