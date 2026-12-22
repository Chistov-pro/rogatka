(() => {
  'use strict';
  // Enable only after the same-origin intake gateway has been approved and tested.
  const enabled = false;
  if (!enabled) return;
  const form = document.getElementById('private-order');
  const status = document.getElementById('order-status');
  const submit = form.querySelector('button');
  const product = new URLSearchParams(location.search).get('product');
  if ([...form.elements.product.options].some(option => option.value === product)) {
    form.elements.product.value = product;
  }
  status.textContent = 'Запрос не заключает договор.';
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled || !form.reportValidity()) return;
    submit.disabled = true;
    const data = form.elements;
    try {
      const response = await fetch('/api/orders', {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: data.name.value, phone: data.phone.value, product: data.product.value,
          quantity: data.quantity.valueAsNumber, website: data.website.value,
          consent: data.consent.checked, consent_version: 'quote-v1'
        })
      });
      if (response.status !== 202) {
        status.textContent = response.status === 429 ? 'Повторите попытку позже.' :
          'Заявка не принята. Проверьте поля и попробуйте снова.';
        return;
      }
      form.reset();
      status.textContent = 'Запрос принят.';
    } catch {
      status.textContent = 'Не удалось подтвердить приём. Повторите попытку позже.';
    } finally { submit.disabled = false; }
  });
  form.hidden = false;
  submit.disabled = false;
})();
