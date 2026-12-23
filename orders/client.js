(() => {
  'use strict';
  const endpoint = 'https://d5d143a11v4pr048mcs7.sive1a5y.apigw.yandexcloud.net/orders';
  if (document.querySelector('meta[name="orders-api"]')?.content !== endpoint) return;
  const form = document.getElementById('private-order');
  const status = document.getElementById('order-status');
  const submit = form.querySelector('button');
  const selection = new URLSearchParams(location.search);
  const product = selection.get('product');
  const quantity = selection.get('quantity');
  if (quantity && /^(?:[1-9][0-9]?|100)$/.test(quantity)) {
    form.elements.quantity.value = quantity;
  }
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
      const response = await fetch(endpoint, {
        method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: data.name.value, phone: data.phone.value, product: data.product.value,
          quantity: data.quantity.valueAsNumber, website: data.website.value,
          consent: data.consent.checked, consent_version: 'quote-v1'
        })
      });
      if (response.status === 503) {
        status.textContent = 'Сервис приёма заявок временно недоступен. Попробуйте позже. Заполненные поля сохранены.';
        return;
      }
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
