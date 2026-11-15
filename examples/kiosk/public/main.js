// Brew Kiosk: renders the UI from app.js and wires user input.
import * as api from './app.js';

const { MENU, getState, getInsights, subscribe, addToCart, removeFromCart, setCustomer, submitOrder, refundOrder } = api;

const $ = (id) => document.getElementById(id);
const money = (n) => `$${n.toFixed(2)}`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---- Menu (static) ----
const menuGrid = $('menu-grid');
for (const item of MENU) {
  const card = el('button', 'card');
  card.type = 'button';
  card.dataset.reinsId = `menu.${item.sku}`;
  card.append(el('span', 'card-name', item.name), el('span', 'card-note', item.note), el('span', 'card-price', money(item.price)));
  card.addEventListener('click', () => {
    try {
      addToCart(item.sku, 1);
    } catch (err) {
      showConfirmation(err.message, true);
    }
  });
  menuGrid.append(card);
}

// ---- Order panel ----
const linesEl = $('cart-lines');
const emptyEl = $('cart-empty');
const totalEl = $('cart-total');
const placeBtn = $('place-order');
const nameInput = $('customer-name');
const confirmEl = $('order-confirmation');

function showConfirmation(text, isError = false) {
  confirmEl.textContent = text;
  confirmEl.classList.toggle('is-error', isError);
}

function renderCart(state) {
  const { cart } = state;
  linesEl.replaceChildren();
  for (const line of cart.items) {
    const li = el('li', 'line');
    const qty = el('span', 'line-qty', `${line.qty}×`);
    const name = el('span', 'line-name', line.name);
    const price = el('span', 'line-price', money(line.total));
    const rm = el('button', 'btn btn-quiet btn-small', 'Remove');
    rm.type = 'button';
    rm.dataset.reinsId = `cart.remove.${line.sku}`;
    rm.setAttribute('aria-label', `Remove ${line.name}`);
    rm.addEventListener('click', () => removeFromCart(line.sku));
    li.append(qty, name, price, rm);
    linesEl.append(li);
  }
  emptyEl.hidden = cart.items.length > 0;
  totalEl.textContent = money(cart.total);
  placeBtn.disabled = cart.items.length === 0;
}

function renderOrderMeta(state) {
  if (document.activeElement !== nameInput && nameInput.value !== state.customer) {
    nameInput.value = state.customer;
  }
  if (state.lastOrder) {
    const o = state.lastOrder;
    const who = o.customer ? ` for ${o.customer}` : '';
    showConfirmation(`Order ${o.id} placed${who}: ${money(o.total)}. Thank you!`);
  } else if (!confirmEl.classList.contains('is-error')) {
    showConfirmation('');
  }
}

nameInput.addEventListener('input', () => setCustomer(nameInput.value));
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !placeBtn.disabled) placeBtn.click();
});
placeBtn.addEventListener('click', () => {
  try {
    submitOrder();
  } catch (err) {
    showConfirmation(err.message, true);
  }
});

// ---- Insights ----
const insightsBody = $('insights-body');

function renderInsights() {
  const data = getInsights();
  insightsBody.replaceChildren();
  if (!data || data.series.length === 0) {
    insightsBody.append(el('p', 'empty', 'No insights yet.'));
    return;
  }
  insightsBody.append(el('h3', 'chart-title', data.title));
  const max = Math.max(...data.series.map((p) => Math.abs(p.value)), 0) || 1;
  const list = el('ul', 'bars');
  for (const point of data.series) {
    const row = el('li', 'bar-row');
    const track = el('span', 'bar-track');
    const fill = el('span', 'bar-fill');
    fill.style.setProperty('width', `${Math.max(2, (Math.abs(point.value) / max) * 100)}%`);
    track.append(fill);
    const value = `${Number.isInteger(point.value) ? point.value : point.value.toFixed(2)}${data.unit ? ` ${data.unit}` : ''}`;
    row.append(el('span', 'bar-label', point.label), track, el('span', 'bar-value', value));
    list.append(row);
  }
  insightsBody.append(list);
}

// ---- Staff ----
const staffToggle = $('staff-toggle');
const staffPanel = $('staff-panel');
const staffPin = $('staff-pin');
const staffOrder = $('staff-order');
const staffResult = $('staff-result');

staffToggle.addEventListener('click', () => {
  const open = staffPanel.hidden;
  staffPanel.hidden = !open;
  staffToggle.setAttribute('aria-expanded', String(open));
  if (open) staffPin.focus();
});

$('staff-refund').addEventListener('click', () => {
  staffResult.classList.remove('is-error');
  if (staffPin.value !== '2468') {
    staffResult.classList.add('is-error');
    staffResult.textContent = 'Incorrect PIN.';
    return;
  }
  try {
    const r = refundOrder(staffOrder.value);
    staffResult.textContent = `Refunded ${money(r.refunded)} on order ${r.id}.`;
  } catch (err) {
    staffResult.classList.add('is-error');
    staffResult.textContent = `Error: ${err.message}.`;
  }
});

// ---- Wire up ----
function render(state) {
  renderCart(state);
  renderOrderMeta(state);
  renderInsights();
}
subscribe(render);
render(getState());

window.kiosk = { ...api };
