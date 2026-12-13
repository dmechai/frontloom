export function installInteractionDialog({$, tr, node}) {
  let resolveCurrent;
  let hideTimer;
  async function show({title, message, confirmText, cancelText, confirmOnly = false}) {
    const dialog = $('interactionDialog');
    if (dialog.open) { close(false); await new Promise(resolve => setTimeout(resolve, 85)); }
    clearTimeout(hideTimer);
    $('interactionTitle').textContent = title || tr('请确认', 'Please confirm');
    $('interactionMessage').replaceChildren(...String(message || '').split('\n\n').filter(Boolean).map(text => node('p', text)));
    $('interactionAccept').textContent = confirmText || tr('确认', 'Confirm');
    $('interactionCancel').textContent = cancelText || tr('取消', 'Cancel');
    $('interactionCancel').hidden = confirmOnly;
    return new Promise(resolve => {
      resolveCurrent = resolve;
      dialog.classList.remove('closing');
      dialog.showModal();
      $('interactionAccept').focus();
    });
  }
  function close(result) {
    const dialog = $('interactionDialog');
    if (!dialog.open) return;
    const resolve = resolveCurrent;
    resolveCurrent = undefined;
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
    event.preventDefault();
    close(document.activeElement.id === 'interactionCancel' ? false : true);
  });
  $('interactionDialog').addEventListener('close', () => {
    if (resolveCurrent) { const resolve = resolveCurrent; resolveCurrent = undefined; resolve(false); }
  });
  return {
    frontloomConfirm: message => show({title: tr('确认操作', 'Confirm action'), message}),
    frontloomNotice: message => show({title: tr('提示', 'Notice'), message, confirmOnly: true}),
  };
}
