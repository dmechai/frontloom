export function installInteractionDialog({$, tr, node}) {
  let resolveCurrent;
  let hideTimer;
  let readValue;
  async function show({title, message, content, confirmText, cancelText, confirmOnly = false, onResolve}) {
    const dialog = $('interactionDialog');
    if (dialog.open) { close(false); await new Promise(resolve => setTimeout(resolve, 85)); }
    clearTimeout(hideTimer);
    $('interactionTitle').textContent = title || tr('请确认', 'Please confirm');
    const container = $('interactionMessage');
    const paragraphs = String(message || '').split('\n\n').filter(Boolean).map(text => node('p', text));
    const extras = Array.isArray(content) ? content.filter(Boolean) : content ? [content] : [];
    container.replaceChildren(...paragraphs, ...extras);
    $('interactionAccept').textContent = confirmText || tr('确认', 'Confirm');
    $('interactionCancel').textContent = cancelText || tr('取消', 'Cancel');
    $('interactionCancel').hidden = confirmOnly;
    readValue = onResolve;
    return new Promise(resolve => {
      resolveCurrent = resolve;
      dialog.classList.remove('closing');
      dialog.showModal();
      $('interactionAccept').focus();
    });
  }
  function close(accepted) {
    const dialog = $('interactionDialog');
    if (!dialog.open) return;
    const resolve = resolveCurrent;
    const mapper = readValue;
    const result = mapper ? mapper(accepted) : accepted;
    resolveCurrent = undefined;
    readValue = undefined;
    dialog.classList.add('closing');
    hideTimer = setTimeout(() => {
      if (dialog.open) dialog.close();
      dialog.classList.remove('closing');
      resolve?.(result);
    }, 80);
  }
  $('interactionAccept').onclick = () => close(true);
  $('interactionCancel').onclick = () => close(false);
  $('interactionDialog').addEventListener('cancel', event => { event.preventDefault(); close(false); });
  $('interactionDialog').addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.repeat) return;
    if (document.activeElement?.type === 'checkbox') return;
    event.preventDefault();
    close(document.activeElement.id === 'interactionCancel' ? false : true);
  });
  $('interactionDialog').addEventListener('close', () => {
    if (resolveCurrent) {
      const resolve = resolveCurrent;
      const mapper = readValue;
      resolveCurrent = undefined;
      readValue = undefined;
      resolve(mapper ? mapper(false) : false);
    }
  });
  async function frontloomChoiceDialog({title, message = '', modes = [], defaultMode = '', warnings = [], checkbox = null, confirmText, cancelText}) {
    const content = [];
    let selectedMode = defaultMode || modes[0]?.value || '';
    let checked = Boolean(checkbox?.checked);
    if (modes.length) {
      const fieldset = document.createElement('fieldset');
      fieldset.className = 'brief-confirm-modes';
      const legend = document.createElement('legend');
      legend.textContent = tr('选择生成方式', 'Generation mode');
      fieldset.append(legend);
      for (const option of modes) {
        const label = document.createElement('label');
        label.className = 'brief-confirm-option';
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'briefRegenerateMode';
        input.value = option.value;
        input.checked = option.value === selectedMode;
        input.onchange = () => { if (input.checked) selectedMode = option.value; };
        const copy = node('span', '');
        copy.append(node('strong', option.label), node('small', option.description));
        label.append(input, copy);
        fieldset.append(label);
      }
      content.push(fieldset);
    }
    if (warnings.length) {
      const list = node('div', '', 'brief-confirm-warnings');
      for (const item of warnings) {
        const alert = node('p', item.text, 'brief-confirm-alert');
        alert.dataset.tone = item.tone || 'info';
        list.append(alert);
      }
      content.push(list);
    }
    if (checkbox) {
      const wrap = document.createElement('label');
      wrap.className = 'brief-confirm-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.onchange = () => { checked = input.checked; };
      wrap.append(input, node('span', checkbox.label));
      content.push(wrap);
    }
    return show({
      title,
      message,
      content,
      confirmText: confirmText || tr('开始生成', 'Start'),
      cancelText: cancelText || tr('取消', 'Cancel'),
      onResolve: accepted => ({confirmed: Boolean(accepted), mode: selectedMode, checked}),
    });
  }
  return {
    frontloomConfirm: message => show({title: tr('确认操作', 'Confirm action'), message}),
    frontloomNotice: message => show({title: tr('提示', 'Notice'), message, confirmOnly: true}),
    frontloomChoiceDialog,
  };
}
