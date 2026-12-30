'use strict';

/* =================================================================
   Configuración
   ================================================================= */
const CURRENCY = 'Bs ';
const STATUS_LABELS = {
  pendiente: 'Pendiente',
  confirmado: 'Confirmado',
  preparando: 'En preparación',
  enviado: 'Enviado',
  entregado: 'Entregado',
  cancelado: 'Cancelado',
};
const PROGRESS_STEPS = ['pendiente', 'confirmado', 'preparando', 'enviado', 'entregado'];
const VENDOR_STATUS_LABELS = { pending: 'Pendiente', approved: 'Aprobado', rejected: 'Rechazado' };
const PAYMENT_LABELS = { pendiente: 'Pago pendiente', pagado: 'Pagado' };
const CATEGORIES = ['Hombre', 'Mujer', 'Unisex'];
const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/* =================================================================
   Utilidades
   ================================================================= */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const app = $('#app');
// App de administración (Android): abre /admin-app y solo muestra el panel.
const ADMIN_APP = location.pathname.replace(/\/+$/, '') === '/admin-app';
if (ADMIN_APP) {
  document.body.classList.add('app-mode');
  document.title = 'Distinto Admin';
  const tag = $('.brand-tag');
  if (tag) tag.textContent = 'Panel de administración';
  $('.brand')?.setAttribute('href', '#/admin');
  const mf = document.createElement('link');
  mf.rel = 'manifest';
  mf.href = '/admin-app.webmanifest';
  document.head.append(mf);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Bs 1.234,50 (con punto de miles también desde 1.000).
function money(n) {
  const [int, dec] = Math.abs(Number(n) || 0).toFixed(2).split('.');
  return `${Number(n) < 0 ? '−' : ''}${CURRENCY}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`;
}

// "2026-10-15" -> "15/10/2026"
const fmtDay = (d) => String(d || '').split('-').reverse().join('/');

function fmtDate(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + 'Z');
  return d.toLocaleString('es', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

async function api(path, options = {}) {
  const opts = { method: 'GET', headers: {}, credentials: 'same-origin', ...options };
  if (opts.body && typeof opts.body !== 'string') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.user) {
      state.user = null;
      renderNav();
    }
    throw new Error(data.error || 'Ocurrió un error');
  }
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function openModal(html) {
  $('#modalBody').innerHTML = html;
  $('#modal').hidden = false;
  document.body.style.overflow = 'hidden';
  return $('#modalBody');
}

function closeModal() {
  $('#modal').hidden = true;
  $('#modalBody').innerHTML = '';
  document.body.style.overflow = '';
}

$('#modalClose').addEventListener('click', closeModal);
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modal').hidden) closeModal(); });

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

async function withBusy(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function productImage(p) {
  return p.image
    ? `<img src="${esc(p.image)}" alt="${esc(p.name)}" loading="lazy">`
    : '<img class="placeholder-emblem" src="/img/emblem.png" alt="" aria-hidden="true">';
}

function badge(status, labels = STATUS_LABELS) {
  return `<span class="badge ${esc(status)}">${esc(labels[status] || status)}</span>`;
}

// "Pago en revisión": el cliente ya subió su comprobante y falta que la tienda lo confirme.
// Agrega al aviso si se pudo enviar el correo al cliente.
function emailNote(result) {
  if (result === 'sent') return ' · correo enviado al cliente';
  return '';
}
function emailWarning(result) {
  if (!result || ['sent', 'no-email', 'off'].includes(result)) return;
  setTimeout(() => toast(`No se pudo enviar el correo al cliente: ${result}`, true), 3300);
}

function payBadge(status, hasProof = false) {
  if (status === 'pendiente' && hasProof) return '<span class="badge pay-revision">Pago en revisión</span>';
  return `<span class="badge pay-${esc(status)}">${esc(PAYMENT_LABELS[status] || status)}</span>`;
}

// Enlace de WhatsApp; a los números bolivianos de 8 dígitos se les agrega el código 591.
function waLink(phone, message = '') {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 8) digits = '591' + digits;
  return `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ''}`;
}

function readImageFile(file, maxMb = 4) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('Elige una imagen'));
    if (file.size > maxMb * 1024 * 1024) return reject(new Error(`La imagen debe pesar menos de ${maxMb} MB`));
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('No se pudo leer la imagen'));
    reader.readAsDataURL(file);
  });
}

let settingsCache = null;
async function getSettings() {
  if (!settingsCache) settingsCache = (await api('/api/settings')).settings;
  return settingsCache;
}

// Pedidos hechos desde este navegador (clientes sin cuenta).
const myOrders = {
  read() {
    try { return JSON.parse(localStorage.getItem('myOrders')) || []; } catch { return []; }
  },
  add(order) {
    const list = this.read().filter((o) => o.token !== order.token);
    list.unshift({ id: order.id, token: order.token });
    try { localStorage.setItem('myOrders', JSON.stringify(list.slice(0, 30))); } catch { /* sin almacenamiento */ }
  },
};

/* =================================================================
   Estado
   ================================================================= */
const state = {
  user: null,
  tab: {},
};

// Clave de cada línea del carrito: "12" (frasco sellado) o "12:d5" (decant de 5 ml).
const cartKey = (id, ml) => (ml ? `${id}:d${ml}` : String(id));
const parseKey = (key) => { const [id, d] = String(key).split(':d'); return { id, ml: d ? Number(d) : null }; };

const cart = {
  key() { return state.user ? `cart_${state.user.id}` : 'cart_guest'; },
  read() {
    try { return JSON.parse(localStorage.getItem(this.key())) || {}; } catch { return {}; }
  },
  write(items) {
    try { localStorage.setItem(this.key(), JSON.stringify(items)); } catch { /* sin almacenamiento */ }
    renderNav();
  },
  add(id, qty) {
    const items = this.read();
    items[id] = Math.min(999, (items[id] || 0) + qty);
    this.write(items);
  },
  set(id, qty) {
    const items = this.read();
    if (qty > 0) items[id] = Math.min(999, qty); else delete items[id];
    this.write(items);
  },
  clear() { this.write({}); },
  count() { return Object.values(this.read()).reduce((a, b) => a + b, 0); },
};

/* =================================================================
   Navegación
   ================================================================= */
function renderNav() {
  const nav = $('#nav');
  const route = location.hash.split('?')[0] || '#/';
  const link = (href, label, extra = '') =>
    `<a href="${href}" class="${route === href ? 'active' : ''}">${label}${extra}</a>`;
  let html = link('#/', 'Inicio') + link('#/catalogo', 'Catálogo');
  if (!state.user) {
    const n = cart.count();
    html += link('#/carrito', 'Carrito', n ? ` <span class="badge count">${n}</span>` : '');
    if (myOrders.read().length) html += link('#/mis-pedidos', 'Mis pedidos');
    if (raffleOn()) html += link('#/sorteo', 'Sorteo', ' <span class="nav-gift">🎁</span>');
  } else {
    const n = cart.count();
    html += link('#/carrito', 'Carrito', n ? ` <span class="badge count">${n}</span>` : '');
    html += link('#/admin', 'Administración');
    html += '<button class="link" data-action="logout">Salir</button>';
  }
  nav.innerHTML = html;
  renderTabbar(route);
}

// Barra de navegación inferior para celulares (estilo app).
const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z"/>',
  grid: '<rect x="3" y="3" width="7.5" height="7.5" rx="1"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1"/>',
  bag: '<path d="M5 8h14l-1 13H6z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  panel: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  out: '<path d="M15 4h4v16h-4M10 16l4-4-4-4M14 12H3"/>',
  gift: '<rect x="3" y="9" width="18" height="12" rx="1"/><path d="M3 13h18M12 9v12M12 9c-1.5-3-6-4-6-1.5S10 9 12 9c2 0 6 .5 6-1.5S13.5 6 12 9"/>',
};
function renderTabbar(route) {
  const bar = $('#tabbar');
  if (ADMIN_APP) { renderAppTabbar(bar); return; }
  const n = cart.count();
  const item = (href, icon, label, { badge: count = 0, action = '', match = [] } = {}) => {
    const active = route === href || match.some((m) => route.startsWith(m));
    const attrs = action ? `href="#" data-action="${action}"` : `href="${href}"`;
    return `<a ${attrs} class="tab-item ${active ? 'active' : ''}" ${icon === 'bag' ? 'data-cart-icon' : ''}>
      <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon]}</svg>
      ${count ? `<span class="tab-badge">${count}</span>` : ''}
      <span>${label}</span></a>`;
  };
  let html = item('#/', 'home', 'Inicio') + item('#/catalogo', 'grid', 'Catálogo');
  if (!state.user) {
    html += item('#/carrito', 'bag', 'Carrito', { badge: n });
    html += item('#/mis-pedidos', 'receipt', 'Pedidos', { match: ['#/pedido/'] });
    if (raffleOn()) html += item('#/sorteo', 'gift', 'Sorteo');
  } else {
    html += item('#/carrito', 'bag', 'Carrito', { badge: n, match: ['#/pedido/'] });
    html += item('#/admin', 'panel', 'Admin');
    html += item('#/', 'out', 'Salir', { action: 'logout' });
  }
  bar.innerHTML = html;
}

async function logout() {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  state.user = null;
  $('#nav').classList.remove('open');
  toast('Sesión cerrada');
  location.hash = ADMIN_APP ? '#/login' : '#/';
  renderNav();
}

$('#tabbar').addEventListener('click', (e) => {
  const a = e.target.closest('[data-action="logout"]');
  if (!a) return;
  e.preventDefault();
  if (confirm('¿Cerrar sesión?')) logout();
});

$('#nav').addEventListener('click', async (e) => {
  if (e.target.closest('a')) $('#nav').classList.remove('open');
  if (e.target.dataset.action === 'logout') await logout();
});
$('#menuToggle').addEventListener('click', () => $('#nav').classList.toggle('open'));

const routes = {
  '#/': viewHome,
  '#/catalogo': viewCatalog,
  '#/carrito': viewShopCart,
  '#/mis-pedidos': viewMyOrders,
  '#/login': viewLogin,
  '#/sorteo': viewRaffle,
  '#/admin': () => viewAdmin(state.tab.admin || 'resumen'),
};

async function router() {
  const route = location.hash.split('?')[0] || '#/';
  // En la app solo existen el ingreso y el panel.
  if (ADMIN_APP && route !== '#/login' && !route.startsWith('#/admin')) { location.replace('#/admin'); return; }
  renderNav();
  window.scrollTo(0, 0);
  app.classList.remove('page-enter');
  void app.offsetWidth; // reinicia la animación de entrada
  app.classList.add('page-enter');
  // Modo "Próximamente": los visitantes ven la pantalla de lanzamiento (salvo para ingresar).
  const soon = !ADMIN_APP && settingsCache?.coming_soon === '1' && !state.user && route !== '#/login';
  document.body.classList.toggle('soon-mode', soon);
  document.body.classList.toggle('on-admin', route.startsWith('#/admin')); // sin nieve mientras se trabaja en el panel
  // El tema de Navidad es para la tienda: el panel y la pantalla de ingreso quedan como siempre.
  if (xmasActive()) document.body.classList.toggle('xmas-mode', !route.startsWith('#/admin') && route !== '#/login');
  if (nyActive()) document.body.classList.toggle('ny-mode', !route.startsWith('#/admin') && route !== '#/login');
  if (soon) { viewComingSoon(); return; }
  const view = route.startsWith('#/pedido/') ? () => viewTrack(route.slice('#/pedido/'.length))
    : route.startsWith('#/admin/') ? () => viewAdmin(route.slice('#/admin/'.length))
    : routes[route] || viewHome;
  const done = showLoader(loaderTextFor(route));
  try {
    await view();
    track('view');
  } catch (err) {
    app.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  } finally {
    await done();
  }
}

window.addEventListener('hashchange', router);

/* =================================================================
   Vistas públicas
   ================================================================= */
async function viewHome() {
  const panelLink = state.user?.role === 'admin' ? '<a class="btn" href="#/admin">Ir a mi panel</a>' : '<a class="btn" href="#/mis-pedidos">Mis pedidos</a>';
  const mode = cardMode();
  const bf = bfActive();
  const marqueeItems = (bf
    ? ['Black Distinto', '<span class="script">Tu fragancia, tu sello</span>', 'Perfumes originales', 'Descuentos especiales', 'Paga con QR', 'Santa Cruz']
    : ['Distinto SCZ', '<span class="script">Tu fragancia, tu sello</span>', 'Perfumes originales', 'Hombre', 'Mujer', 'Unisex', 'Santa Cruz'])
    .map((t) => (t.startsWith('<') ? t : `<span>${t}</span>`)).join('<span class="dot">◇</span>');
  const hero = !bf && nyActive() ? nyHero() : !bf && xmasActive() ? xmasHero() : bf ? `
    <section class="bf-hero">
      <div class="bf-glow" aria-hidden="true"></div>
      <div class="bf-hero-content">
        <div class="bf-kicker"><span class="bf-pill">Solo por tiempo limitado</span></div>
        <h1 class="bf-title"><span class="bf-word">BLACK</span><span class="bf-word outline">DISTINTO</span></h1>
        <div class="bf-sub"><strong>El Black Friday de Distinto SCZ</strong> · descuentos especiales en perfumes originales</div>
        ${countdownHTML(bfEnd(), `La oferta termina el ${fmtEnd(bfEnd())}`)}
        <div class="hero-actions">
          <a class="btn solid bf-cta" href="#/catalogo?ofertas">Ver ofertas</a>
          <a class="btn" href="#/catalogo">Todo el catálogo</a>
        </div>
      </div>
      <div class="bf-visual" aria-hidden="true">
        <div class="ring"></div><div class="ring dashed"></div><div class="ring pulse"></div><div class="ring pulse two"></div><div class="orbit"></div>
        <img src="/img/emblem.png" alt="">
        <div class="bf-stamp"><span>BLACK</span><span>DISTINTO</span></div>
      </div>
    </section>` : `
    <section class="hero brand-hero">
      <div class="hero-content">
        <div class="eyebrow">Perfumería · Santa Cruz</div>
        <h1 class="hero-name"><span class="word" style="animation-delay:.15s">DISTINTO</span> <span class="word" style="animation-delay:.35s">SCZ</span></h1>
        <div class="hero-tag"><span class="typed" id="typed"></span></div>
        <div class="hero-rule"></div>
        <p>Fragancias originales que hablan por ti. Elige tu perfume, haz tu pedido en línea y paga al instante con QR.</p>
        <div class="hero-actions">
          <a class="btn solid" href="#/catalogo">Comprar ahora</a>
          ${panelLink}
        </div>
      </div>
      <div class="hero-visual" aria-hidden="true">
        <div class="ring"></div>
        <div class="ring dashed"></div>
        <div class="ring pulse"></div>
        <div class="ring pulse two"></div>
        <div class="orbit"></div>
        <img src="/img/emblem.png" alt="">
      </div>
    </section>`;
  app.innerHTML = `
    ${hero}
    <div id="homePresale"></div>
    <div class="marquee ${bf ? 'bf-marquee' : ''}" aria-hidden="true"><div class="marquee-track">${marqueeItems}<span class="dot">◇</span>${marqueeItems}<span class="dot">◇</span></div></div>
    ${raffleBanner()}
    <div id="homeCombos"></div>
    <section class="section bf-deals" id="deals" hidden>
      <div class="section-head">
        <div><div class="eyebrow bf-eyebrow">${bfActive() ? 'Black Distinto' : xmasActive() ? 'Regalos en oferta' : 'Ofertas'}</div><h2>Ofertas imperdibles</h2></div>
        <a class="btn sm" href="#/catalogo?ofertas">Ver todas</a>
      </div>
      <div id="dealsGrid"></div>
    </section>
    <section class="section bestsellers ${xmasActive() ? 'gift-section' : ''}" id="bestsellers" hidden>
      <div class="section-head">
        ${xmasActive()
          ? '<div><div class="eyebrow">🎁 Navidad</div><h2>El mejor regalo para esta Navidad</h2></div>'
          : '<div><div class="eyebrow">Top ventas</div><h2>Los más vendidos</h2></div>'}
        <a class="btn sm" href="#/catalogo">Ver catálogo</a>
      </div>
      <div id="bestGrid"></div>
    </section>
    <section class="section new-arrivals" id="newArrivals" hidden>
      <div class="section-head">
        <div><div class="eyebrow">Recién llegados</div><h2>Lo nuevo</h2></div>
        <a class="btn sm" href="#/catalogo?nuevo">Ver todo</a>
      </div>
      <div id="newGrid"></div>
    </section>
    <div class="features">
      <div class="feature"><div class="num">01</div><h3>Elige</h3><p class="muted small">Explora el catálogo y agrega tus perfumes favoritos al carrito.</p></div>
      <div class="feature"><div class="num">02</div><h3>Pide</h3><p class="muted small">Deja tu nombre y celular. No necesitas crear una cuenta.</p></div>
      <div class="feature"><div class="num">03</div><h3>Paga con QR</h3><p class="muted small">Escanea nuestro QR, sube tu comprobante y sigue el estado de tu pedido en línea.</p></div>
    </div>
    <section class="section">
      <div class="section-head"><h2>Destacados</h2><a class="btn sm" href="#/catalogo">Ver todo</a></div>
      <div id="featured"></div>
    </section>`;
  if (bf) startCountdown();
  else typeWriter($('#typed'), 'Tu fragancia, tu sello');
  const { perfumes, combos = [] } = await api('/api/catalog');
  rememberCatalog(perfumes);
  rememberCombos(combos);
  fillXmasHero(perfumes);
  fillPresale(perfumes, { mode, countdown: !bf });
  $('#homeCombos').innerHTML = combosSection(combos, { eyebrow: bfActive() ? 'Black Distinto' : 'Combos', title: 'Combos especiales', id: 'combos' });
  const deals = perfumes.filter((p) => p.discount_pct > 0 && !p.sold_out).sort((a, b) => b.discount_pct - a.discount_pct);
  if (deals.length) {
    $('#deals').hidden = false;
    $('#dealsGrid').innerHTML = `<div class="grid best-grid">${deals.slice(0, 8).map((p) => productCard(p, { mode })).join('')}</div>`;
  }
  // En Navidad (hasta el 6 de enero) la sección muestra "El mejor regalo"; si aún no se eligió
  // ninguno, se usan los más vendidos para que no quede vacía.
  const gifts = xmasActive() ? perfumes.filter((p) => p.gift) : [];
  const best = gifts.length ? gifts : perfumes.filter((p) => p.bestseller);
  const fresh = perfumes.filter((p) => p.new_rank).sort((a, b) => a.new_rank - b.new_rank);
  if (fresh.length) {
    $('#newArrivals').hidden = false;
    $('#newGrid').innerHTML = `<div class="grid best-grid">${fresh.slice(0, 8).map((p) => productCard(p, { mode })).join('')}</div>`;
  }
  if (best.length) {
    $('#bestsellers').hidden = false;
    $('#bestGrid').innerHTML = `<div class="grid best-grid">${best.map((p) => productCard(p, { mode })).join('')}</div>`;
  }
  $('#featured').innerHTML = perfumes.length
    ? `<div class="grid carousel">${perfumes.slice(0, 8).map((p) => productCard(p, { mode })).join('')}</div>`
    : '<div class="empty">Pronto publicaremos nuestro catálogo.</div>';
}

// 20 -> "20", 12.5 -> "12,5"
const fmtPct = (n) => String(Math.round(Number(n) * 10) / 10).replace('.', ',');
// Porcentaje entero que representa un descuento en Bs (mínimo 1%).
const pctOff = (off, price) => (off > 0 && price > 0 ? Math.max(1, Math.round((off / price) * 100)) : 0);

// Etiqueta y precio con descuento de una tarjeta de perfume.
function discountBadge(p) {
  if (!(p.discount_pct > 0)) return '';
  // Solo dice "Oferta": el porcentaje no se muestra al cliente.
  return '<span class="bf-badge single"><i>OFERTA</i></span>';
}
function priceHtml(p) {
  if (p.discount_pct > 0 && p.list_price > p.price) {
    return `<div class="product-price has-deal"><s class="old-price">${money(p.list_price)}</s><span class="deal-price">${money(p.price)}</span></div>`;
  }
  return `<div class="product-price">${money(p.price)}</div>`;
}

function typeWriter(el, textValue, delay = 900) {
  if (!el) return;
  if (reducedMotion) { el.textContent = textValue; return; }
  let i = 0;
  const tick = () => {
    if (!el.isConnected) return;
    el.textContent = textValue.slice(0, ++i);
    if (i < textValue.length) setTimeout(tick, 70);
  };
  setTimeout(tick, delay);
}

// Todos ven la tienda como cliente (el administrador también, para probarla y hacer pedidos de prueba).
function cardMode() {
  return 'shop';
}

function productCard(p, { mode = 'view' } = {}) {
  const decants = mode === 'shop' ? (p.decants || []) : [];
  const sealedOut = Boolean(p.sold_out);
  // Si el sellado está agotado pero hay decants, el perfume sigue disponible en decant.
  const soldOut = sealedOut && !decants.length;
  const startMl = sealedOut && decants.length ? decants[0].ml : '';
  // Sellado o decant: un menú desplegable (no un cuadro con todos los tamaños).
  const variants = decants.length ? `
          <label class="variant-pick">
            <span class="variant-label">Presentación</span>
            <select data-variant-select aria-label="Elige sellado o decant">
              <option value="" ${startMl ? '' : 'selected'} ${sealedOut ? 'disabled' : ''}>Sellado${p.size_ml ? ` ${p.size_ml} ml` : ''} · ${sealedOut ? 'Agotado' : moneyShort(p.price)}</option>
              ${decants.map((d) => `<option value="${d.ml}" data-price="${d.price}" ${startMl === d.ml ? 'selected' : ''}>Decant ${fmtMl(d.ml)} ml · ${moneyShort(d.price)}</option>`).join('')}
            </select>
          </label>` : '';
  const locked = Boolean(p.locked);
  const addBlock = (label) => soldOut
    ? '<div class="product-actions"><button class="btn sm" disabled>Agotado</button></div>'
    : locked
    ? `<div class="product-actions"><a class="btn sm solid presale-cta" target="_blank" rel="noopener" href="${esc(waLink(settingsCache?.whatsapp || '', `Hola Distinto SCZ, me interesa el ${[p.brand, p.name].filter(Boolean).join(' ')} de la preventa. ¿Puedo apartarlo?`))}">Apartar por WhatsApp</a></div>`
    : `
          <div class="product-actions">
            <div class="qty">
              <button type="button" data-qty="-1" aria-label="Menos">−</button>
              <input type="number" min="1" max="999" value="1" aria-label="Cantidad">
              <button type="button" data-qty="1" aria-label="Más">+</button>
            </div>
            <button class="btn sm solid" data-add="${p.id}">${label}</button>
          </div>`;
  return `
    <article class="product ${soldOut ? 'sold-out' : ''} ${p.discount_pct > 0 ? 'on-sale' : ''} ${decants.length ? 'has-decants' : ''} ${p.presale ? 'is-presale' : ''}" data-id="${p.id}" data-ml="${startMl}">
      <div class="product-img">${productImage(p)}${soldOut ? '<span class="stock-badge out">Agotado</span>' : p.presale ? '<span class="new-badge presale-badge">Preventa</span>' : p.new_rank ? '<span class="new-badge">Nuevo</span>' : ''}${p.bestseller ? `<span class="best-badge">★ Más vendido</span>` : ''}${discountBadge(p)}${decants.length ? '<span class="decant-badge">Decants</span>' : ''}</div>
      <div class="product-body">
        <div class="product-brand">${esc(p.brand || 'Perfume')}</div>
        <div class="product-name">${esc(p.name)}</div>
        <div class="product-meta">${[p.category, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).map(esc).join(' · ')}</div>
        ${p.description ? `<div class="product-desc">${esc(p.description)}</div>` : ''}
        ${mode === 'vendor' ? `
          <div class="product-prices">
            <div><div class="lbl">Precio sugerido</div><div class="val">${money(p.suggested_price)}</div></div>
            <div><div class="lbl">Tu comisión</div><div class="val gold">${money(p.commission)}</div></div>
          </div>
          ${addBlock('Agregar')}`
        : `<div class="price-slot">${locked ? presalePriceHtml() : startMl ? `<div class="product-price">${money(decants[0].price)}<small class="decant-tag">Decant ${fmtMl(startMl)} ml</small></div>` : priceHtml(p)}</div>${variants}${mode === 'shop' ? addBlock('Al carrito') : ''}`}
      </div>
    </article>`;
}

// Botones de cantidad y "agregar al carrito" de cualquier tarjeta de perfume.
// Al cambiar Sellado / Decant en el menú se actualiza el precio de la tarjeta.
app.addEventListener('change', (e) => {
  const sel = e.target.closest('[data-variant-select]');
  if (!sel) return;
  const card = sel.closest('.product');
  const opt = sel.selectedOptions[0];
  card.dataset.ml = sel.value;
  const p = catalogById[card.dataset.id];
  $('.price-slot', card).innerHTML = sel.value
    ? `<div class="product-price">${money(Number(opt.dataset.price))}<small class="decant-tag">Decant ${fmtMl(Number(sel.value))} ml</small></div>`
    : (p ? priceHtml(p) : '');
});

app.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-qty], [data-add]');
  const card = btn && btn.closest('.product');
  if (!card) return;
  const input = $('.qty input', card);
  if (btn.dataset.qty) {
    input.value = Math.max(1, Math.min(999, (Number(input.value) || 1) + Number(btn.dataset.qty)));
    return;
  }
  const qty = Math.max(1, Math.min(999, Math.floor(Number(input.value)) || 1));
  const id = btn.dataset.add;
  const ml = Number(card.dataset.ml) || null;
  const key = cartKey(id, ml);
  // Se consulta al servidor si alcanza el stock (el número exacto solo lo ve el administrador).
  btn.disabled = true;
  hasStock(id, (cart.read()[key] || 0) + qty, ml).then((ok) => {
    btn.disabled = false;
    if (!ok) return;
    addToCart(btn, card, input, key, qty, ml);
  });
});

function addToCart(btn, card, input, id, qty, ml = null) {
  cart.add(id, qty);
  track('cart');
  // Pequeña animación en el ícono del carrito y en el botón.
  for (const el of [$('[data-cart-icon]'), btn]) {
    if (!el) continue;
    el.classList.remove('bump');
    void el.offsetWidth;
    el.classList.add('bump');
  }
  input.value = 1;
  const tab = state.user?.role === 'vendor' && $$('.tab')[1];
  if (tab) tab.textContent = `Carrito (${cart.count()})`;
  toast(`${ml ? `Decant ${fmtMl(ml)} ml` : 'Perfume'} agregado al carrito (${qty})`);
}

// Precio corto para el menú de presentación: "Bs 150" (sin ,00 si es entero).
const moneyShort = (n) => (Number(n) % 1 ? money(n) : `Bs ${Number(n).toLocaleString('es-BO')}`);
// 5 -> "5", 2.5 -> "2,5"
const fmtMl = (n) => String(n).replace('.', ',');
// Perfumes del catálogo por id (para cambiar el precio al elegir Sellado o Decant).
const catalogById = {};
function rememberCatalog(perfumes) { perfumes.forEach((p) => { catalogById[p.id] = p; }); }

async function hasStock(id, quantity, decantMl = null) {
  try {
    const { ok, message } = await api('/api/catalog/check', { method: 'POST', body: { perfume_id: Number(id), quantity, decant_ml: decantMl } });
    if (!ok) toast(message, true);
    return ok;
  } catch (err) {
    toast(err.message, true);
    return false;
  }
}

// ---- Tipo de perfume por marca: Diseñador / Árabe / Nicho ----
const LINES = [['disenador', 'Diseñador'], ['arabe', 'Árabe'], ['nicho', 'Nicho']];
const LINE_NAMES = Object.fromEntries(LINES);
// Clasificación inicial (la confirmó el dueño). Desde el panel se puede cambiar cada marca.
const DEFAULT_BRAND_LINES = {
  'carolina herrera': 'disenador', 'jean paul gaultier': 'disenador', valentino: 'disenador', nautica: 'disenador',
  xerjoff: 'nicho',
  afnan: 'arabe', 'al haramain': 'arabe', armaf: 'arabe', asdaaf: 'arabe', dumont: 'arabe', emper: 'arabe',
  'french avenue': 'arabe', 'jo milano': 'arabe', khadlaj: 'arabe', king: 'arabe', lattafa: 'arabe',
  'maison alhambra': 'arabe', mykonos: 'arabe', rasasi: 'arabe', rayhaan: 'arabe', riff: 'arabe', zimaya: 'arabe',
};
const brandKey = (b) => String(b || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
// "afnan" -> "Afnan", "DUMONT" -> "Dumont", "Jo milano" -> "Jo Milano"
const niceBrand = (b) => String(b || '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (m, sp, ch) => sp + ch.toUpperCase());
function brandLineMap() {
  let saved = {};
  try { saved = JSON.parse(settingsCache?.brand_lines || '{}') || {}; } catch { saved = {}; }
  return { ...DEFAULT_BRAND_LINES, ...saved };
}
// Una marca que nadie clasificó todavía se muestra en Árabe (y el panel avisa).
const lineOf = (p, map = brandLineMap()) => map[brandKey(p.brand)] || 'arabe';
const brandOf = (p) => niceBrand(p.brand) || 'Otras marcas';

// Pestañas Diseñador / Árabe / Nicho, submenú de marcas, buscador y filtros extra.
let catalogLine = null; // se recuerda la pestaña al volver al catálogo
function catalogFilters(perfumes, onChange) {
  const map = brandLineMap();
  const hasDeals = perfumes.some((p) => p.discount_pct > 0);
  const hasDecants = perfumes.some((p) => p.decants?.length);
  const hasNew = perfumes.some((p) => p.new_rank);
  const hasPresale = perfumes.some((p) => p.presale);
  const startPresale = hasPresale && location.hash.includes('preventa');
  const startNew = !startPresale && hasNew && location.hash.includes('nuevo');
  const startDeals = !startNew && !startPresale && hasDeals && location.hash.includes('ofertas');
  const lineCount = {};
  perfumes.forEach((p) => { const l = lineOf(p, map); lineCount[l] = (lineCount[l] || 0) + 1; });
  const lines = LINES.filter(([k]) => lineCount[k]);
  if (!lines.some(([k]) => k === catalogLine)) catalogLine = lines.some(([k]) => k === 'disenador') ? 'disenador' : lines[0]?.[0] || 'disenador';
  const genders = [...new Set(perfumes.map((p) => p.category).filter(Boolean))];
  const html = `
    <div class="line-tabs" role="tablist" aria-label="Tipo de perfume">
      ${lines.map(([k, label]) => `<button type="button" class="line-tab" role="tab" data-line="${k}">${label}<span class="line-count">${lineCount[k]}</span></button>`).join('')}
    </div>
    <div class="brand-bar" id="brandBar">
      <span class="brand-bar-label">Marcas</span>
      <div class="chips" data-group="brand"></div>
    </div>
    <div class="toolbar catalog-tools">
      <input type="search" id="q" placeholder="Buscar en toda la tienda…">
      <div class="chips chips-sm" data-group="cat">
        <button class="chip ${startDeals || startNew || startPresale ? '' : 'active'}" data-val="">Todos</button>
        ${hasPresale ? `<button class="chip chip-presale ${startPresale ? 'active' : ''}" data-val="__preventa">⏳ Preventa</button>` : ''}
        ${hasNew ? `<button class="chip chip-new ${startNew ? 'active' : ''}" data-val="__nuevo">✨ Lo nuevo</button>` : ''}
        ${hasDeals ? `<button class="chip chip-deal ${startDeals ? 'active' : ''}" data-val="__ofertas">${bfActive() ? '🔥 Black Distinto' : '🔥 Ofertas'}</button>` : ''}
        ${hasDecants ? '<button class="chip chip-decant" data-val="__decants">💧 Decants</button>' : ''}
        ${genders.map((c) => `<button class="chip" data-val="${esc(c)}">${esc(c)}</button>`).join('')}
      </div>
    </div>
    <div class="catalog-note small muted" id="catNote" hidden></div>`;
  const bind = (root) => {
    const sel = { cat: startPresale ? '__preventa' : startNew ? '__nuevo' : startDeals ? '__ofertas' : '', brand: '' };
    const isSpecial = () => ['__ofertas', '__decants', '__nuevo', '__preventa'].includes(sel.cat);
    const drawBrands = () => {
      const counts = {};
      perfumes.filter((p) => lineOf(p, map) === catalogLine).forEach((p) => { counts[brandOf(p)] = (counts[brandOf(p)] || 0) + 1; });
      const brands = Object.keys(counts).sort((a, b) => a.localeCompare(b, 'es'));
      $('[data-group="brand"]', root).innerHTML = `
        <button class="chip ${sel.brand ? '' : 'active'}" data-val="">Todas <span class="chip-count">${brands.reduce((n, b) => n + counts[b], 0)}</span></button>
        ${brands.map((b) => `<button class="chip ${sel.brand === b ? 'active' : ''}" data-val="${esc(b)}">${esc(b)} <span class="chip-count">${counts[b]}</span></button>`).join('')}`;
    };
    const apply = () => {
      const q = normText($('#q', root).value.trim());
      // Buscar, ver ofertas o ver decants recorre toda la tienda (no solo la pestaña elegida).
      const global = Boolean(q) || isSpecial();
      $$('.line-tab', root).forEach((t) => {
        const on = !global && t.dataset.line === catalogLine;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', String(on));
      });
      $('#brandBar', root).hidden = global;
      const note = $('#catNote', root);
      note.hidden = !global;
      note.textContent = q ? 'Resultados de toda la tienda · toca una pestaña para volver' : global ? 'Mostrando toda la tienda · toca una pestaña para volver' : '';
      const words = q.split(/\s+/).filter(Boolean);
      const list = perfumes.filter((p) =>
        (global || lineOf(p, map) === catalogLine) &&
        (global || !sel.brand || brandOf(p) === sel.brand) &&
        (!sel.cat || (sel.cat === '__ofertas' ? p.discount_pct > 0 : sel.cat === '__decants' ? p.decants?.length > 0
          : sel.cat === '__nuevo' ? p.new_rank > 0 : sel.cat === '__preventa' ? p.presale > 0 : p.category === sel.cat)) &&
        words.every((w) => normText(`${p.name} ${p.brand} ${p.description || ''}`).includes(w)));
      // "Lo nuevo": el último que llegó va primero.
      if (sel.cat === '__nuevo') list.sort((a, b) => a.new_rank - b.new_rank);
      // Sin marca elegida ni búsqueda: el catálogo se muestra separado por marca.
      onChange(list, { grouped: !global && !sel.brand && new Set(list.map(brandOf)).size > 1 });
    };
    $$('.line-tab', root).forEach((t) => t.addEventListener('click', () => {
      catalogLine = t.dataset.line;
      sel.brand = '';
      if (isSpecial()) { sel.cat = ''; $$('[data-group="cat"] .chip', root).forEach((c) => c.classList.toggle('active', c.dataset.val === '')); }
      $('#q', root).value = '';
      drawBrands();
      apply();
      t.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
    }));
    $('[data-group="brand"]', root).addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      sel.brand = chip.dataset.val;
      $$('.chip', chip.parentElement).forEach((c) => c.classList.toggle('active', c === chip));
      apply();
    });
    $$('[data-group="cat"] .chip', root).forEach((chip) => chip.addEventListener('click', () => {
      $$('[data-group="cat"] .chip', root).forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      sel.cat = chip.dataset.val;
      apply();
    }));
    $('#q', root).addEventListener('input', apply);
    drawBrands();
    apply();
    // Las pestañas quedan fijas justo debajo de la cabecera (que se achica al bajar).
    if (!window.__topbarWatch) {
      window.__topbarWatch = true;
      const setH = () => document.documentElement.style.setProperty('--topbar-h', `${$('#topbar')?.offsetHeight || 56}px`);
      setH();
      window.addEventListener('scroll', setH, { passive: true });
      window.addEventListener('resize', setH);
    }
  };
  return { html, bind };
}

// Cuadrícula de perfumes; agrupada por marca cuando corresponde.
function productGrid(list, mode, { grouped } = {}) {
  if (!list.length) return '<div class="empty">No hay perfumes que coincidan con la búsqueda.</div>';
  if (!grouped) return `<div class="grid">${list.map((p) => productCard(p, { mode })).join('')}</div>`;
  const byBrand = {};
  list.forEach((p) => (byBrand[brandOf(p)] ||= []).push(p));
  return Object.keys(byBrand).sort((a, b) => a.localeCompare(b, 'es')).map((b) => `
    <section class="brand-section">
      <div class="brand-head"><h3>${esc(b)}</h3><span class="muted small">${byBrand[b].length} ${byBrand[b].length === 1 ? 'perfume' : 'perfumes'}</span></div>
      <div class="grid">${byBrand[b].map((p) => productCard(p, { mode })).join('')}</div>
    </section>`).join('');
}

async function viewCatalog() {
  app.innerHTML = `${bfStrip('Descuentos especiales en perfumes originales · toca <u>Black Distinto</u> para ver solo las ofertas')}${nyBanner() || xmasBanner()}<div class="section-head"><div><div class="eyebrow">Colección</div><h2>Catálogo</h2></div></div><div id="catalog"></div>`;
  const { perfumes, combos = [] } = await api('/api/catalog');
  rememberCatalog(perfumes);
  rememberCombos(combos);
  const root = $('#catalog');
  if (combos.length) root.insertAdjacentHTML('beforebegin', combosSection(combos, { eyebrow: 'Ahorra más', title: 'Combos', id: 'catCombos' }));
  if (!perfumes.length) {
    root.innerHTML = '<div class="empty">Aún no hay perfumes en el catálogo.</div>';
    return;
  }
  const draw = (list, opts) => { $('#catalogGrid').innerHTML = productGrid(list, mode, opts); };
  const mode = cardMode();
  const filters = catalogFilters(perfumes, draw);
  root.innerHTML = `${filters.html}<div id="catalogGrid"></div>
    ${mode === 'shop' ? '<div class="center" style="margin-top:2rem"><a class="btn solid" href="#/carrito">Ir al carrito</a></div>'
      : ''}`;
  filters.bind(root);
}

/* ---- Ciudades y forma de entrega ---- */
const CITIES = ['Santa Cruz de la Sierra', 'Montero', 'Warnes', 'La Paz', 'El Alto', 'Cochabamba', 'Sucre', 'Oruro', 'Potosí', 'Tarija', 'Trinidad', 'Cobija'];
const OTHER = 'Otra';

// Lista de ciudades con la opción "Otra" (que muestra un campo para escribirla).
function citySelect(id, name, { exclude = [], required = true } = {}) {
  const opts = CITIES.filter((c) => !exclude.includes(c)).map((c) => `<option>${esc(c)}</option>`).join('');
  return `
    <select id="${id}" data-city-select ${required ? 'required' : ''}>
      <option value="">Elige una ciudad…</option>${opts}<option value="${OTHER}">Otra ciudad…</option>
    </select>
    <input type="hidden" name="${name}">
    <input class="city-other" data-city-other placeholder="Escribe tu ciudad" maxlength="80" hidden>`;
}

function deliveryFields(who) {
  const opt = (value, title, sub) => `
    <label class="delivery-opt"><input type="radio" name="delivery_method" value="${value}" required>
      <span><strong>${title}</strong><small>${sub}</small></span></label>`;
  return `
    <h3 style="margin-top:0.6rem">Entrega</h3>
    <div class="delivery-opts">
      ${opt('recojo', 'Recojo en tienda', 'Sin costo · Santa Cruz')}
      ${opt('domicilio', 'Envío a domicilio', 'Dentro de Santa Cruz')}
      ${opt('envio', 'Envío a otra ciudad', 'Por flota o encomienda')}
    </div>
    <div class="delivery-extra" data-for="domicilio" hidden>
      <div class="field"><label for="d-addr">Dirección de entrega *</label><input id="d-addr" name="client_address" maxlength="250" autocomplete="street-address" placeholder="Barrio, calle, número, referencia"></div>
      <p class="small muted" style="margin:0">El costo del envío se coordina por WhatsApp.</p>
    </div>
    <div class="delivery-extra" data-for="envio" hidden>
      <div class="field"><label for="d-city">Ciudad de destino *</label>${citySelect('d-city', 'delivery_city', { exclude: ['Santa Cruz de la Sierra', 'Montero', 'Warnes'] })}</div>
      <div class="field"><label for="d-rname">Nombre completo de quien recibe *</label><input id="d-rname" name="recipient_name" maxlength="120"></div>
      <div class="form-grid">
        <div class="field"><label for="d-rci">CI de quien recibe *</label><input id="d-rci" name="recipient_ci" maxlength="30" inputmode="numeric"></div>
        <div class="field"><label for="d-rphone">Celular de quien recibe *</label><input id="d-rphone" name="recipient_phone" type="tel" maxlength="40"></div>
      </div>
      <div class="field"><label for="d-addr2">Dirección o agencia de destino *</label><input id="d-addr2" name="client_address" maxlength="250" placeholder="Ej: Terminal de buses, agencia de encomiendas o dirección"></div>
      <p class="small muted" style="margin:0">El costo del envío ${who === 'vendor' ? 'lo paga el cliente y ' : ''}se coordina por WhatsApp.</p>
    </div>`;
}

// Muestra solo los campos de la opción de entrega elegida (y desactiva los demás para que no se envíen).
function syncDelivery(form) {
  const method = form.querySelector('[name="delivery_method"]:checked')?.value;
  form.querySelectorAll('.delivery-extra').forEach((box) => {
    const on = box.dataset.for === method;
    box.hidden = !on;
    box.querySelectorAll('input, select').forEach((el) => {
      el.disabled = !on;
      if (el.matches('[data-city-other], [type="hidden"], [type="radio"]')) return;
      el.required = on && !/opcional/i.test(el.previousElementSibling?.textContent || '');
    });
  });
  syncCities(form);
}

function syncCities(form) {
  form.querySelectorAll('[data-city-select]').forEach((sel) => {
    const other = sel.parentElement.querySelector('[data-city-other]');
    const hidden = sel.parentElement.querySelector('input[type="hidden"]');
    const isOther = sel.value === OTHER;
    other.hidden = !isOther;
    other.required = isOther && !sel.disabled;
    other.disabled = sel.disabled;
    hidden.disabled = sel.disabled;
    hidden.value = isOther ? other.value.trim() : sel.value;
  });
}

document.addEventListener('change', (e) => {
  const form = e.target.closest('form');
  if (!form) return;
  if (e.target.name === 'delivery_method') syncDelivery(form);
  else if (e.target.matches('[data-city-select]')) { syncCities(form); if (e.target.value === OTHER) e.target.parentElement.querySelector('[data-city-other]').focus(); }
});
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-city-other]')) syncCities(e.target.closest('form'));
});

// Texto corto de la entrega para mostrar en los pedidos.
function deliveryHtml(o) {
  if (o.delivery_method === 'recojo') return '<div class="delivery-line"><span class="muted">Entrega:</span> <strong>Recojo en tienda</strong></div>';
  if (o.delivery_method === 'domicilio') return `<div class="delivery-line"><span class="muted">Entrega:</span> <strong>Envío a domicilio</strong> · ${esc(o.client_address || '')}</div>`;
  if (o.delivery_method === 'envio') {
    return `<div class="delivery-line"><span class="muted">Entrega:</span> <strong>Envío a ${esc(o.delivery_city)}</strong> · ${esc(o.client_address || '')}
      <div class="small muted">Recibe: ${esc(o.recipient_name)} · CI ${esc(o.recipient_ci)} · Cel. ${esc(o.recipient_phone)}</div></div>`;
  }
  return '';
}


function viewLogin() {
  if (state.user) { location.hash = state.user.role === 'admin' ? '#/admin' : '#/panel'; return; }
  app.innerHTML = `
    <div class="form-wrap" style="max-width:440px">
      ${ADMIN_APP ? '<img src="/img/emblem.png" alt="" class="app-login-logo">' : ''}
      <div class="eyebrow center">${ADMIN_APP ? 'Distinto SCZ' : 'Bienvenido'}</div>
      <h2 class="center">${ADMIN_APP ? 'Panel de administración' : 'Ingresar'}</h2>
      <form class="card form" id="loginForm">
        <div class="field"><label for="l-email">Correo</label><input id="l-email" name="email" type="email" required autocomplete="email"></div>
        <div class="field"><label for="l-pass">Contraseña</label><input id="l-pass" name="password" type="password" required autocomplete="current-password"></div>
        <button class="btn solid" type="submit">Ingresar</button>
      </form>
    </div>`;
  $('#loginForm').addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      const { user } = await api('/api/login', { method: 'POST', body: formData(e.target) });
      if (ADMIN_APP && user.role !== 'admin') {
        await api('/api/logout', { method: 'POST' }).catch(() => {});
        throw new Error('Esta app es solo para el administrador');
      }
      state.user = user;
      toast(`Hola, ${user.name}`);
      location.hash = user.role === 'admin' ? '#/admin' : '#/panel';
    });
  });
}

function requireRole(role) {
  if (!state.user) { location.hash = '#/login'; return false; }
  if (role === 'admin' && state.user.role !== 'admin') { location.hash = '#/'; return false; }
  return true;
}



// Carrito de la tienda.
function renderCart(body, { perfumes, combos = [], price, commission, formHtml, emptyHref, onSubmit }) {
  const byId = Object.fromEntries(perfumes.map((p) => [String(p.id), p]));
  const draw = () => {
    // Conserva lo que ya se escribió en el formulario al cambiar cantidades.
    const prev = $('#orderForm', body);
    const saved = prev ? $$('input, select, textarea', prev).map((el) => (el.type === 'radio' ? el.checked : el.value)) : null;
    const items = cart.read();
    const decantOf = (key) => { const { id, ml } = parseKey(key); return ml ? (byId[id]?.decants || []).find((d) => d.ml === ml) : null; };
    // Quitar del carrito los perfumes (o decants) que ya no están disponibles.
    const stale = Object.keys(items).filter((key) => {
      if (isComboKey(key)) return !comboCartLine(key, items[key], combos);
      const { id, ml } = parseKey(key); return !byId[id] || (ml && !decantOf(key));
    });
    if (stale.length) {
      if (stale.some(isComboKey)) toast('Un combo de tu carrito ya no está disponible y se quitó', true);
      stale.forEach((key) => delete items[key]); cart.write(items);
    }
    const comboLinesList = Object.entries(items).filter(([key]) => isComboKey(key)).map(([key, qty]) => comboCartLine(key, qty, combos));
    const lines = Object.entries(items).filter(([key]) => !isComboKey(key)).map(([key, qty]) => {
      const { id, ml } = parseKey(key);
      const d = decantOf(key);
      return { key, p: byId[id], qty, ml, unit: d ? d.price : price(byId[id]) };
    });
    const total = [...lines, ...comboLinesList].reduce((sum, l) => sum + l.unit * l.qty, 0);
    const savings = lines.reduce((sum, l) => sum + (!l.ml && l.p.list_price > l.unit ? (l.p.list_price - l.unit) * l.qty : 0), 0)
      + comboLinesList.reduce((sum, l) => sum + l.savings, 0);
    const totalCommission = commission ? lines.reduce((sum, l) => sum + commission(l.p) * l.qty, 0) : 0;
    const tab = state.user?.role === 'vendor' && $$('.tab')[1];
    if (tab) tab.textContent = `Carrito${cart.count() ? ` (${cart.count()})` : ''}`;

    if (!lines.length && !comboLinesList.length) {
      body.innerHTML = `<div class="empty">Tu carrito está vacío.<br><br><a class="btn sm" href="${emptyHref}">Ver el catálogo</a></div>`;
      return;
    }
    body.innerHTML = `
      <div class="cart-layout">
        <div class="card">
          <h3>Productos</h3>
          ${lines.map(({ key, p, qty, ml, unit }) => `
            <div class="cart-line" data-id="${key}">
              <div>
                <div class="product-brand">${esc(p.brand || '')}</div>
                <div style="font-family:var(--serif);font-size:1.2rem">${esc(p.name)} ${ml ? `<span class="decant-tag">Decant ${fmtMl(ml)} ml</span>` : p.size_ml ? `<span class="muted small">${p.size_ml} ml</span>` : ''}</div>
                <div class="small muted">${money(unit)} c/u${!ml && p.discount_pct > 0 && p.list_price > unit ? ` <s>${money(p.list_price)}</s> <span class="bf-mini">Oferta</span>` : ''}${commission ? ` · comisión ${money(commission(p))} c/u` : ''}</div>
              </div>
              <div class="qty">
                <button type="button" data-step="-1" aria-label="Menos">−</button>
                <input type="number" min="1" max="999" value="${qty}" aria-label="Cantidad">
                <button type="button" data-step="1" aria-label="Más">+</button>
              </div>
              <button class="btn sm ghost danger" data-remove aria-label="Quitar">×</button>
            </div>`).join('')}
          ${comboLinesList.map(({ key, combo, qty, opts }) => `
            <div class="cart-line combo-line" data-id="${key}">
              <div>
                <div class="product-brand"><span class="combo-badge inline">Combo</span></div>
                <div style="font-family:var(--serif);font-size:1.2rem">${esc(combo.name)}</div>
                <div class="small combo-choice">${opts.map((o) => `${esc(o.brand || '')} ${esc(optionLabel(o))}`).join(' + ')}</div>
                <div class="small muted">${money(combo.price)} c/u${combo.regular ? ` <s>${money(combo.regular)}</s>` : ''}</div>
              </div>
              <div class="qty">
                <button type="button" data-step="-1" aria-label="Menos">−</button>
                <input type="number" min="1" max="999" value="${qty}" aria-label="Cantidad">
                <button type="button" data-step="1" aria-label="Más">+</button>
              </div>
              <button class="btn sm ghost danger" data-remove aria-label="Quitar">×</button>
            </div>`).join('')}
          <div style="margin-top:1rem">
            ${commission ? `<div class="cart-total"><span class="muted">Comisión total</span><span style="color:var(--gold)">${money(totalCommission)}</span></div>` : ''}
            ${savings > 0 ? `<div class="cart-total bf-savings"><span>${bfActive() ? 'Ahorras con Black Distinto' : 'Ahorras'}</span><span>−${money(savings)}</span></div>` : ''}
            <div class="cart-total big"><span>Total</span><span>${money(total)}</span></div>
          </div>
        </div>
        <form class="card form" id="orderForm">
          ${formHtml}
          <button class="btn ghost" type="button" id="clearCart">Vaciar carrito</button>
        </form>
      </div>`;

    const form = $('#orderForm', body);
    if (saved) $$('input, select, textarea', form).forEach((el, i) => { if (el.type === 'radio') el.checked = saved[i]; else if (saved[i] !== undefined) el.value = saved[i]; });
    syncDelivery(form);

    // Al subir la cantidad se confirma que haya existencias.
    const setQty = async (key, next) => {
      // Los combos se revisan al hacer el pedido (el servidor confirma que haya existencias).
      if (isComboKey(key)) { cart.set(key, next); draw(); return; }
      const { id, ml } = parseKey(key);
      if (next > (cart.read()[key] || 0) && !(await hasStock(id, next, ml))) { draw(); return; }
      const id_ = key; // la línea del carrito se guarda con su clave (sellado o decant)
      cart.set(id_, next);
      draw();
    };
    $$('.cart-line', body).forEach((line) => {
      const id = line.dataset.id;
      const input = $('input', line);
      $$('[data-step]', line).forEach((b) => b.addEventListener('click', () => {
        const next = Math.max(1, Math.min(999, (Number(input.value) || 1) + Number(b.dataset.step)));
        setQty(id, next);
      }));
      input.addEventListener('change', () => setQty(id, Math.max(1, Math.min(999, Math.floor(Number(input.value)) || 1))));
      $('[data-remove]', line).addEventListener('click', () => { cart.set(id, 0); draw(); });
    });
    $('#clearCart').addEventListener('click', () => {
      if (confirm('¿Vaciar el carrito?')) { cart.clear(); draw(); }
    });
    $('#orderForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const payload = {
        ...formData(e.target),
        items: [
          ...lines.map(({ p, qty, ml }) => ({ perfume_id: p.id, quantity: qty, decant_ml: ml })),
          ...comboLinesList.map(({ combo, qty, choices }) => ({ combo_id: combo.id, quantity: qty, choices })),
        ],
      };
      withBusy(e.submitter, () => onSubmit(payload));
    });
  };
  draw();
}


/* =================================================================
   Tienda: carrito del cliente, pago con QR y seguimiento
   ================================================================= */
async function viewShopCart() {
  if (state.user?.role === 'vendor') { location.hash = '#/panel/carrito'; return; }
  app.innerHTML = `${bfStrip('Tus descuentos ya están aplicados en el carrito')}<div class="section-head"><div><div class="eyebrow">Tu compra</div><h2>Carrito</h2></div></div><div id="cartBody"></div>`;
  const { perfumes, combos = [] } = await api('/api/catalog');
  rememberCombos(combos);
  renderCart($('#cartBody'), {
    perfumes,
    combos,
    price: (p) => p.price,
    emptyHref: '#/catalogo',
    formHtml: `
      <h3>Tus datos</h3>
      <div class="field"><label for="c-name">Nombre completo *</label><input id="c-name" name="client_name" required maxlength="120" autocomplete="name"></div>
      <div class="field"><label for="c-phone">Celular / WhatsApp *</label><input id="c-phone" name="client_phone" type="tel" required autocomplete="tel" placeholder="Ej: 70012345"></div>
      <div class="field"><label for="c-email">Correo electrónico (opcional)</label><input id="c-email" name="client_email" type="email" autocomplete="email" inputmode="email" placeholder="tucorreo@gmail.com">
        <span class="small muted">Te enviaremos el estado de tu pedido cada vez que cambie.</span></div>
      ${deliveryFields('client')}
      <div class="field"><label for="c-notes">Notas</label><textarea id="c-notes" name="notes" placeholder="Ej: horario de entrega, referencia…"></textarea></div>
      <p class="small muted" style="margin:0">Al realizar el pedido te mostraremos nuestro <strong style="color:var(--fg)">QR de pago</strong>.</p>
      <button class="btn solid" type="submit">Realizar pedido</button>`,
    onSubmit: async (payload) => {
      const { order } = await api('/api/public/orders', { method: 'POST', body: payload });
      myOrders.add(order);
      cart.clear();
      location.hash = `#/pedido/${order.token}`;
    },
  });
}

async function viewTrack(token) {
  const [{ order }, settings] = await Promise.all([api(`/api/public/orders/${encodeURIComponent(token)}`), getSettings()]);
  const pending = order.payment_status !== 'pagado' && order.status !== 'cancelado';
  const qr = settings.payment_qr;
  const waMsg = `Hola Distinto SCZ, hice el pedido #${order.id} por ${money(order.total)}. Les envío mi comprobante de pago.`;
  const wa = settings.whatsapp ? waLink(settings.whatsapp, waMsg) : '';

  let payCard;
  if (order.status === 'cancelado') {
    payCard = '<div class="card pay-card center"><h3>Pedido cancelado</h3><p class="muted">Si tienes dudas, escríbenos.</p></div>';
  } else if (!pending) {
    payCard = '<div class="card pay-card center paid"><div class="paid-check">✓</div><h3>Pago confirmado</h3><p class="muted">¡Gracias! Estamos preparando tu pedido.</p></div>';
  } else if (order.has_proof) {
    // Ya pagó y subió el comprobante: no se muestra más el QR.
    payCard = `
      <div class="card pay-card center review">
        <div class="paid-check review-check">✓</div>
        <h3>Comprobante recibido</h3>
        <p class="muted" style="margin:0">Estamos verificando tu pago de <strong style="color:var(--fg)">${money(order.total)}</strong>.
          Te avisaremos cuando esté confirmado; puedes ver el estado aquí mismo.</p>
        <label class="link-btn" for="proofFile">¿Te equivocaste de imagen? Subir otro comprobante</label>
        <input type="file" id="proofFile" accept="image/png,image/jpeg,image/webp" hidden>
      </div>`;
  } else {
    payCard = `
      <div class="card pay-card">
        <div class="eyebrow">Paga con QR</div>
        <div class="pay-amount"><span class="muted small">Total a pagar</span><strong>${money(order.total)}</strong></div>
        <img class="qr-img" src="${esc(qr)}" alt="QR de pago de Distinto SCZ">
        <ol class="pay-steps">
          <li>Abre <strong>Yape</strong> o la app de tu banco.</li>
          <li>Escanea el QR. Si estás en el celular, <strong>descárgalo</strong> y súbelo desde tu galería.</li>
          <li>Paga <strong>${money(order.total)}</strong> y en el concepto escribe <strong>Pedido #${order.id}</strong>.</li>
          <li>Sube aquí la captura de tu comprobante.</li>
        </ol>
        <div class="btn-row">
          <a class="btn" href="${esc(qr)}" download="QR-Distinto-SCZ">Descargar QR</a>
          <label class="btn solid" for="proofFile">Subir comprobante</label>
          <input type="file" id="proofFile" accept="image/png,image/jpeg,image/webp" hidden>
          ${wa ? `<a class="btn" href="${esc(wa)}" target="_blank" rel="noopener">Enviar por WhatsApp</a>` : ''}
        </div>
        ${order.has_proof ? '<p class="ok-note">✓ Recibimos tu comprobante. Lo revisaremos y confirmaremos tu pago.</p>' : ''}
      </div>`;
  }

  app.innerHTML = `
    ${bfStrip('Gracias por comprar en Black Distinto · mira más ofertas')}
    <div class="section-head">
      <div>
        <div class="eyebrow">Pedido #${order.id} · ${fmtDate(order.created_at)}</div>
        <h2>${pending ? `¡Gracias, ${esc(order.client_name.split(' ')[0])}!` : `Pedido #${order.id}`}</h2>
        ${pending ? `<p class="muted" style="margin:0">${order.has_proof
          ? 'Recibimos tu pedido y tu comprobante. Estamos verificando el pago.'
          : 'Recibimos tu pedido. Solo falta el pago para empezar a prepararlo.'}</p>` : ''}
      </div>
      <div class="btn-row">${badge(order.status)} ${payBadge(order.payment_status, order.has_proof)}</div>
    </div>
    <div class="pay-layout">
      ${payCard}
      <div class="card">
        <h3>Estado del pedido</h3>
        ${progressBar(order.status)}
        <ul class="order-items" style="margin-top:1.2rem">
          ${order.items.map((it) => `<li><span>${it.quantity} × ${esc(it.perfume_name)}</span><span>${money(it.unit_price * it.quantity)}</span></li>`).join('')}
        </ul>
        <div class="cart-total big"><span>Total</span><span>${money(order.total)}</span></div>
        <p class="small muted">${[order.client_name, order.client_phone, order.client_email].filter(Boolean).map(esc).join(' · ')}</p>
        ${order.delivery_method ? deliveryHtml(order) : order.client_address ? `<p class="small muted">${esc(order.client_address)}</p>` : ''}
        ${order.admin_note ? `<p class="small"><span class="muted">Mensaje de la tienda:</span> ${esc(order.admin_note)}</p>` : ''}
        <h3 style="margin-top:1.5rem">Historial</h3>
        <ul class="timeline">
          ${order.history.map((h) => `<li>${badge(h.status)} <span class="muted">${fmtDate(h.created_at)}</span>${h.note ? `<div>${esc(h.note)}</div>` : ''}</li>`).join('')}
        </ul>
        <div class="track-link">
          <span class="small muted">Guarda este enlace para ver tu pedido cuando quieras:</span>
          <button class="btn sm" id="copyLink">Copiar enlace</button>
        </div>
      </div>
    </div>`;

  $('#copyLink').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(location.href); toast('Enlace copiado'); } catch { prompt('Copia este enlace:', location.href); }
  });
  const proof = $('#proofFile');
  if (proof) proof.addEventListener('change', () => withBusy(null, async () => {
    const data = await readImageFile(proof.files[0], 5);
    await api(`/api/public/orders/${encodeURIComponent(token)}/proof`, { method: 'POST', body: { data } });
    toast('Comprobante enviado. ¡Gracias!');
    viewTrack(token);
  }));
}

async function viewMyOrders() {
  app.innerHTML = `${bfStrip('¿Te falta algo? Aprovecha las ofertas antes de que terminen')}<div class="section-head"><div><div class="eyebrow">Tus compras</div><h2>Mis pedidos</h2></div></div><div id="myOrders"></div>`;
  const saved = myOrders.read();
  const results = await Promise.all(saved.map((o) => api(`/api/public/orders/${o.token}`).then((r) => r.order).catch(() => null)));
  const orders = results.filter(Boolean);
  $('#myOrders').innerHTML = orders.length
    ? `<div class="orders">${orders.map((o) => `
        <a class="order" href="#/pedido/${esc(o.token)}" style="display:block">
          <div class="order-head">
            <div><div class="title">Pedido #${o.id}</div><div class="small muted">${fmtDate(o.created_at)} · ${o.items.reduce((n, it) => n + it.quantity, 0)} producto(s)</div></div>
            <div class="btn-row">${badge(o.status)} ${payBadge(o.payment_status, o.has_proof)}</div>
          </div>
          <div class="order-foot"><span class="small muted">Total <strong style="color:var(--fg)">${money(o.total)}</strong></span><span class="btn sm">Ver pedido</span></div>
        </a>`).join('')}</div>`
    : '<div class="empty">Aún no hiciste pedidos desde este dispositivo.<br><br><a class="btn sm" href="#/catalogo">Ver el catálogo</a></div>';
}

function progressBar(status) {
  if (status === 'cancelado') return '';
  const idx = PROGRESS_STEPS.indexOf(status);
  return `<div class="progress">${PROGRESS_STEPS.map((s, i) =>
    `<div class="step ${i <= idx ? 'done' : ''}">${STATUS_LABELS[s]}</div>`).join('')}</div>`;
}

// Ventana que pide la contraseña del administrador antes de una acción delicada.
function confirmWithPassword({ title, message, button, action, extraHtml = '', collect = () => ({}) }) {
  const root = openModal(`
    <div class="eyebrow">Confirmar con tu contraseña</div>
    <h3>${esc(title)}</h3>
    ${message ? `<p class="muted small">${esc(message)}</p>` : ''}
    <form class="form" id="pwConfirm">
      ${extraHtml}
      <div class="field"><label for="pc-pass">Contraseña de administrador</label><input id="pc-pass" type="password" required autocomplete="current-password"></div>
      <div class="btn-row">
        <button class="btn solid danger-solid" type="submit">${esc(button)}</button>
        <button class="btn ghost" type="button" id="pcCancel">Cancelar</button>
      </div>
    </form>`);
  $('#pcCancel', root).addEventListener('click', closeModal);
  const form = $('#pwConfirm', root);
  setTimeout(() => (form.querySelector('[data-first]') || $('#pc-pass', root)).focus(), 50);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const extra = collect(form);
    if (extra === null) return;
    withBusy(e.submitter, async () => {
      await action($('#pc-pass', root).value, extra);
      // Cerrar solo la ventana de la contraseña (la acción pudo abrir otra con el resultado).
      if ($('#pwConfirm')) closeModal();
    });
  });
}

// Devolución: el administrador elige cuántas unidades le devolvieron de cada perfume.
function returnModal({ title, lines, action }) {
  confirmWithPassword({
    title,
    message: 'Escribe SOLO lo que te devolvieron. Lo demás se queda como vendido. Las unidades devueltas vuelven a tu stock.',
    button: 'Confirmar devolución',
    extraHtml: `
      <div class="return-lines">
        ${lines.map((l, i) => `
          <div class="return-line">
            <div><strong>${esc(l.name)}</strong><div class="small muted">Vendidos: ${l.qty} · ${money(l.price)} c/u</div>
              <div class="small" data-keep="${i}"></div></div>
            <label class="return-qty"><span class="small muted">Devueltos</span>
              <span class="return-stepper">
                <button type="button" data-ret-step="-1" data-i="${i}" aria-label="Menos">−</button>
                <input type="number" min="0" max="${l.qty}" step="1" value="0" data-ret="${i}" aria-label="Unidades devueltas" ${i === 0 ? 'data-first' : ''}>
                <button type="button" data-ret-step="1" data-i="${i}" aria-label="Más">+</button>
              </span></label>
          </div>`).join('')}
      </div>
      <div class="return-total small">Se devuelve: <strong data-ret-total></strong><div class="muted" data-ret-keep></div></div>
      <div class="field"><label for="rt-note">Motivo (opcional)</label><input id="rt-note" maxlength="200" placeholder="Ej: no le gustó, venía dañado…"></div>`,
    collect: (form) => {
      const items = lines.map((l, i) => ({ id: l.id, quantity: Math.floor(Number($(`[data-ret="${i}"]`, form).value)) || 0 }))
        .filter((it) => it.quantity > 0);
      if (!items.length) { toast('Pon al menos 1 unidad devuelta', true); return null; }
      if (items.some((it) => it.quantity > lines.find((l) => l.id === it.id).qty)) { toast('No puedes devolver más de lo vendido', true); return null; }
      return { items, note: $('#rt-note', form).value };
    },
    action: (password, { items, note }) => action(items, password, note),
  });
  const form = $('#pwConfirm');
  const qtyOf = (i, l) => Math.min(l.qty, Math.max(0, Math.floor(Number($(`[data-ret="${i}"]`, form).value)) || 0));
  const sum = () => {
    let back = 0;
    let kept = 0;
    lines.forEach((l, i) => {
      const r = qtyOf(i, l);
      back += r * l.price;
      kept += (l.qty - r) * l.price;
      const el = $(`[data-keep="${i}"]`, form);
      el.textContent = r ? `Se queda vendido: ${l.qty - r}` : '';
      el.classList.toggle('return-on', r > 0);
    });
    $('[data-ret-total]', form).textContent = money(back);
    $('[data-ret-keep]', form).textContent = `La venta queda en ${money(kept)}`;
  };
  $$('[data-ret]', form).forEach((i) => i.addEventListener('input', sum));
  $$('[data-ret-step]', form).forEach((b) => b.addEventListener('click', () => {
    const input = $(`[data-ret="${b.dataset.i}"]`, form);
    const line = lines[Number(b.dataset.i)];
    input.value = Math.min(line.qty, Math.max(0, (Number(input.value) || 0) + Number(b.dataset.retStep)));
    sum();
  }));
  sum();
}

function orderCard(o, { admin = false, statuses = [] } = {}) {
  const direct = o.source === 'cliente';
  const who = direct
    ? '<span class="badge source">Cliente directo</span>'
    : admin ? `Vendedor: <strong style="color:var(--fg)">${esc(o.vendor_name || '—')}</strong>` : '';
  const phone = admin && o.client_phone
    ? `<a href="${esc(waLink(o.client_phone, `Hola ${o.client_name}, te escribimos de Distinto SCZ por tu pedido #${o.id}.`))}" target="_blank" rel="noopener" style="text-decoration:underline">${esc(o.client_phone)}</a>`
    : esc(o.client_phone || '');
  return `
    <article class="order" data-id="${o.id}">
      <div class="order-head">
        <div>
          <div class="title">${admin ? `<input type="checkbox" class="order-pick" data-pick="${o.id}" aria-label="Seleccionar pedido #${o.id}">` : ''}Pedido #${o.id} · ${esc(o.client_name)}</div>
          <div class="small muted">${fmtDate(o.created_at)}${who ? ` · ${who}` : ''}</div>
        </div>
        <div class="btn-row">${badge(o.status)} ${admin || direct ? payBadge(o.payment_status, Boolean(o.payment_proof)) : ''}</div>
      </div>
      <div class="order-body">
        ${progressBar(o.status)}
        <ul class="order-items">
          ${o.items.map((it) => `<li><span>${it.quantity} × ${esc(it.perfume_name)}</span><span>${money(it.unit_price * it.quantity)}</span></li>`).join('')}
        </ul>
        ${phone || o.client_email ? `<div class="small muted">${[phone, admin && o.client_email ? `<a href="mailto:${esc(o.client_email)}" style="text-decoration:underline">${esc(o.client_email)}</a>` : ''].filter(Boolean).join(' · ')}</div>` : ''}
        ${o.delivery_method ? deliveryHtml(o) : o.client_address ? `<div class="small muted">${esc(o.client_address)}</div>` : ''}
        ${o.notes ? `<div class="small"><span class="muted">Notas:</span> ${esc(o.notes)}</div>` : ''}
        ${o.admin_note ? `<div class="small"><span class="muted">Nota del administrador:</span> ${esc(o.admin_note)}</div>` : ''}
        ${admin && o.payment_proof ? `<div class="small"><a href="${esc(o.payment_proof)}" target="_blank" rel="noopener" class="btn sm">Ver comprobante de pago</a></div>` : ''}
      </div>
      <div class="order-foot">
        <div class="totals">
          <span class="small muted">Total <strong style="color:var(--fg)">${money(o.total)}</strong></span>
          ${direct ? '' : `<span class="small muted">Comisión <strong style="color:var(--gold)">${money(o.total_commission)}</strong></span>`}
        </div>
        <div class="btn-row">
          <button class="btn sm ghost" data-detail="${o.id}">Historial</button>
          ${admin && o.status !== 'cancelado' && raffleOn() ? `<button class="btn sm" data-coupon="${o.id}">🎟 Cupón</button>` : ''}
          ${admin && o.status !== 'cancelado' ? `<button class="btn sm ghost" data-return-order="${o.id}">↩ Devolución</button>` : ''}
          ${admin ? `<button class="btn sm ghost danger" data-delete-order="${o.id}">Eliminar</button>` : ''}
          ${admin ? `
            ${o.payment_status === 'pagado'
              ? `<button class="btn sm ghost" data-pay="${o.id}" data-pay-to="pendiente">Marcar no pagado</button>`
              : `<button class="btn sm ok" data-pay="${o.id}" data-pay-to="pagado">Confirmar pago</button>`}
            <select data-status="${o.id}" aria-label="Cambiar estado" style="width:auto;padding:0.4rem 0.6rem">
              ${statuses.map((st) => `<option value="${st}" ${st === o.status ? 'selected' : ''}>${STATUS_LABELS[st]}</option>`).join('')}
            </select>
            <button class="btn sm solid" data-save-status="${o.id}">Actualizar estado</button>` : ''}
          ${!admin && o.status === 'pendiente' ? `<button class="btn sm danger" data-cancel="${o.id}">Cancelar</button>` : ''}
        </div>
      </div>
    </article>`;
}

async function showOrderHistory(id) {
  const { order } = await api(`/api/orders/${id}`);
  openModal(`
    <div class="eyebrow">Pedido #${order.id}</div>
    <h3>${esc(order.client_name)}</h3>
    <p class="small muted">${order.source === 'cliente'
      ? `Cliente directo · ${esc(order.client_phone || '')}`
      : `Vendedor: ${esc(order.vendor_name || '—')}${order.vendor_phone ? ' · ' + esc(order.vendor_phone) : ''}`}</p>
    ${progressBar(order.status)}
    <h3 style="margin-top:1.5rem">Historial</h3>
    <ul class="timeline">
      ${order.history.map((h) => `<li>${badge(h.status)} <span class="muted">${fmtDate(h.created_at)}</span>${h.note ? `<div>${esc(h.note)}</div>` : ''}</li>`).join('')}
    </ul>`);
}

function orderFilterBar(statuses, current) {
  return `<div class="chips" style="margin-bottom:1.2rem">
    <button class="chip ${!current ? 'active' : ''}" data-filter="">Todos</button>
    ${statuses.map((s) => `<button class="chip ${s === current ? 'active' : ''}" data-filter="${s}">${STATUS_LABELS[s]}</button>`).join('')}
  </div>`;
}


/* =================================================================
   Panel del administrador
   ================================================================= */
async function viewAdmin(tab) {
  if (!requireRole('admin')) return;
  if (!ADMIN_TABS[tab]) tab = 'resumen';
  state.tab.admin = tab;
  // En la app cada sección tiene su dirección, así el botón "atrás" del celular vuelve a la anterior.
  if (ADMIN_APP && location.hash !== `#/admin/${tab}`) {
    history[location.hash.startsWith('#/admin/') ? 'pushState' : 'replaceState'](null, '', `#/admin/${tab}`);
  }
  const done = showLoader('Cargando…', 500);
  try {
    await renderAdmin(tab);
  } finally {
    await done();
  }
}

async function renderAdmin(tab) {
  const summary = await api('/api/admin/summary');
  const tabs = [
    ['resumen', 'Resumen'],
    ['visitas', 'Visitas'],
    ['catalogo', 'Catálogo'],
    ['combos', 'Combos'],
    ['stock', 'Stock'],
    ['sorteo', 'Sorteo'],
    ['pedidos', `Pedidos${summary.openOrders ? ` (${summary.openOrders})` : ''}`],
    ['cuenta', 'Pagos y cuenta'],
  ];
  app.innerHTML = `
    <div class="panel-head"><div><div class="eyebrow">Administración</div><h2 style="margin:0">Panel de control</h2></div></div>
    <nav class="tabs">${tabs.map(([k, l]) => `<button class="tab ${k === tab ? 'active' : ''}" data-tab="${k}">${l}</button>`).join('')}</nav>
    <div id="tabBody"></div>`;
  $$('[data-tab]').forEach((b) => b.addEventListener('click', () => viewAdmin(b.dataset.tab)));
  if (ADMIN_APP) {
    state.openOrders = summary.openOrders;
    $('.panel-head h2').textContent = ADMIN_TABS[tab] || 'Panel';
    renderTabbar();
  }
  const body = $('#tabBody');
  const views = { resumen: adminSummary, visitas: adminVisits, catalogo: adminPerfumes, combos: adminCombos, stock: adminStock, sorteo: adminRaffle, pedidos: adminOrders, cuenta: adminAccount };
  await (views[tab] || views.resumen)(body, summary);
}

function adminSummary(body, s) {
  const soon = settingsCache?.coming_soon === '1';
  body.innerHTML = `
    <div class="card launch-card ${soon ? 'is-soon' : 'is-open'}">
      <div>
        <div class="eyebrow" style="margin:0">Estado de la tienda</div>
        <h3 style="margin:0.3rem 0">${soon ? '🔒 Modo "Próximamente"' : '🟢 Abierta al público'}</h3>
        <p class="small muted" style="margin:0">${soon
          ? 'Los visitantes ven una pantalla de "Muy pronto". Tú sigues entrando y trabajando normalmente. No se reciben pedidos.'
          : 'Cualquier persona puede ver el catálogo y hacer pedidos.'}</p>
      </div>
      <button class="btn ${soon ? 'solid' : ''}" id="launchToggle">${soon ? 'Abrir la tienda al público' : 'Poner en "Próximamente"'}</button>
    </div>
    ${nyCard()}
    <form class="card bf-card ${settingsCache?.black_friday === '1' ? 'is-on' : ''}" id="bfForm">
      <div>
        <div class="eyebrow" style="margin:0">Campaña</div>
        <h3 style="margin:0.3rem 0">🖤 Black Distinto ${settingsCache?.black_friday === '1' ? (bfActive() ? '· <span class="bf-red">Activo</span>' : '· terminó') : '· apagado'}</h3>
        <p class="small muted" style="margin:0">Cambia la página al diseño Black Distinto con cuenta regresiva y la sección de ofertas. Los descuentos se ponen en cada perfume (Catálogo → Descuento %).</p>
      </div>
      <div class="bf-controls">
        <label class="checkbox"><input type="checkbox" name="black_friday" ${settingsCache?.black_friday === '1' ? 'checked' : ''}> Diseño Black Distinto encendido</label>
        <div class="field" style="margin:0"><label for="bf-end">Termina el</label><input type="datetime-local" id="bf-end" name="black_friday_end" value="${esc(settingsCache?.black_friday_end || '2026-11-30T23:59')}"></div>
        <button class="btn solid" type="submit">Guardar</button>
      </div>
    </form>
    <div class="stats">
      <div class="stat stat-link" data-go="visitas"><div class="lbl">Personas hoy en la página</div><div class="val">${s.visitorsToday}</div></div>
      <div class="stat stat-link" data-go="visitas"><div class="lbl">En la página ahora</div><div class="val">${s.visitorsLive}</div></div>
      <div class="stat"><div class="lbl">Perfumes publicados</div><div class="val">${s.activePerfumes}</div></div>
      <div class="stat"><div class="lbl">Pedidos en curso</div><div class="val">${s.openOrders}</div></div>
      <div class="stat"><div class="lbl">Pedidos de clientes en curso</div><div class="val">${s.openCustomerOrders}</div></div>
      <div class="stat"><div class="lbl">Pagos por confirmar</div><div class="val">${s.unpaidCustomerOrders}</div></div>
      <div class="stat"><div class="lbl">Ventas entregadas · mes</div><div class="val">${money(s.monthSales)}</div></div>
    </div>
    ${s.lowStock?.length ? `
      <div class="card stock-alert">
        <h3 style="margin-top:0">⚠ Stock bajo</h3>
        <ul class="order-items">
          ${s.lowStock.map((p) => `<li><span>${esc([p.brand, p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · '))}</span><span class="stock-badge ${p.stock <= 0 ? 'out' : ''}">${p.stock <= 0 ? 'Agotado' : `Quedan ${p.stock}`}</span></li>`).join('')}
        </ul>
        <button class="btn sm" data-go="catalogo">Reponer stock</button>
      </div>` : ''}
    <div class="btn-row">
      <button class="btn" data-go="catalogo">Agregar perfume</button>
      <button class="btn" data-go="pedidos">Gestionar pedidos</button>
    </div>`;
  bindNyCard(body);
  $$('[data-go]', body).forEach((b) => b.addEventListener('click', () => viewAdmin(b.dataset.go)));
  $('#bfForm', body).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    withBusy(e.submitter, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: { black_friday: f.black_friday.checked, black_friday_end: f.black_friday_end.value } })).settings;
      applyBlackFriday();
      toast(f.black_friday.checked ? 'Black Distinto encendido 🖤' : 'Black Distinto apagado');
      viewAdmin('resumen');
    });
  });
  $('#launchToggle', body).addEventListener('click', (e) => {
    const goSoon = !soon;
    if (!confirm(goSoon
      ? '¿Poner la tienda en modo "Próximamente"? Los visitantes no podrán ver el catálogo ni hacer pedidos.'
      : '¿Abrir la tienda al público? Todos podrán ver el catálogo y hacer pedidos.')) return;
    withBusy(e.currentTarget, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: { coming_soon: goSoon } })).settings;
      toast(goSoon ? 'Tienda en modo "Próximamente"' : '¡Tienda abierta al público! 🎉');
      viewAdmin('resumen');
    });
  });
}


// Búsqueda del catálogo del administrador (se conserva al guardar cambios).
let catalogQuery = '';

// Vuelve a cargar la tabla del catálogo sin moverse de donde estabas.
async function reloadCatalog(flashId) {
  const body = $('#tabBody');
  if (state.tab.admin !== 'catalogo' || !body) return viewAdmin('catalogo');
  const y = window.scrollY;
  await adminPerfumes(body);
  window.scrollTo(0, y);
  const row = flashId && $(`[data-row-id="${flashId}"]`, body);
  if (row) { row.classList.remove('row-flash'); void row.offsetWidth; row.classList.add('row-flash'); }
}

async function adminPerfumes(body) {
  const { perfumes } = await api('/api/admin/perfumes');
  body.innerHTML = `
    <div class="section-head" style="margin-top:0">
      <h2>Catálogo</h2>
      <div class="btn-row">
        <button class="btn" id="importPrices">⇪ Actualizar precios desde archivo</button>
        <button class="btn solid" id="newPerfume">+ Agregar perfume</button>
      </div>
    </div>
    ${showcaseCard(perfumes)}
    ${brandLinesCard(perfumes)}
    ${perfumes.length ? `
      <div class="catalog-search">
        <input type="search" id="catSearch" placeholder="Buscar por nombre, marca o categoría…" value="${esc(catalogQuery)}" aria-label="Buscar perfume">
        <span class="small muted" id="catCount"></span>
      </div>
      <div class="empty" id="catNone" hidden>Ningún perfume coincide con la búsqueda.</div>
      <div class="table-wrap"><table class="stack">
        <thead><tr><th></th><th>Perfume</th><th>Categoría</th><th class="num">Precio</th><th class="num">Descuento</th><th class="num">Stock</th><th>Estado</th><th class="num">Acciones</th></tr></thead>
        <tbody>
          ${perfumes.map((p) => `
            <tr data-row-id="${p.id}" data-search="${esc(`${p.name} ${p.brand || ''} ${p.category || ''}`.toLowerCase())}">
              <td class="cell-thumb">${p.image ? `<img class="thumb" src="${esc(p.image)}" alt="">` : '<div class="thumb"></div>'}</td>
              <td class="cell-title"><strong>${esc(p.name)}</strong><div class="small muted">${esc(p.brand || '')}${p.size_ml ? ` · ${p.size_ml} ml` : ''}</div>
                ${p.decants_on ? `<div class="small decant-note">💧 Decants: ${(() => { try { return JSON.parse(p.decants || '[]').map((d) => `${fmtMl(d.ml)} ml ${money(d.price)}`).join(' · '); } catch { return ''; } })()}</div>` : ''}
                <div class="flag-row">
                  <button type="button" class="best-toggle ${p.bestseller ? 'on' : ''}" data-best="${p.id}" title="Mostrar en «Los más vendidos» del inicio">${p.bestseller ? '★ Más vendido' : '☆ Más vendido'}</button>
                  <button type="button" class="best-toggle flag-new ${p.new_rank ? 'on' : ''}" data-show="new" data-pid="${p.id}" title="Mostrar en «Lo nuevo»">${p.new_rank ? '✨ Nuevo' : '✧ Nuevo'}</button>
                  <button type="button" class="best-toggle flag-presale ${p.presale ? 'on' : ''}" data-show="presale" data-pid="${p.id}" title="Poner en la preventa (precio oculto hasta la fecha)">${p.presale ? '⏳ Preventa' : '+ Preventa'}</button>
                  ${xmasOnAdmin() ? `<button type="button" class="best-toggle flag-gift ${p.gift ? 'on' : ''}" data-show="gift" data-pid="${p.id}" title="Mostrar en «El mejor regalo para esta Navidad»">${p.gift ? '🎁 Regalo' : '+ Regalo'}</button>` : ''}
                </div></td>
              <td class="muted" data-label="Categoría">${esc(p.category || '—')}</td>
              <td class="num" data-label="Precio">${money(p.suggested_price)}${p.presale && presaleLocked() ? `<div class="small muted">oculto hasta el ${esc(presaleDay())}</div>` : ''}</td>
              <td class="num" data-label="Descuento (Bs)"><div class="disc-ctl"><span>Bs</span><input type="number" min="0" step="0.01" value="${p.discount_bs > 0 ? p.discount_bs : ''}" placeholder="0" data-disc="${p.id}" aria-label="Descuento en Bs"></div>
                ${p.discount_bs > 0 ? `<div class="small bf-red">${money(p.suggested_price - p.discount_bs)} · -${pctOff(p.discount_bs, p.suggested_price)}%</div>` : ''}</td>
              <td class="num" data-label="Stock">${stockControl(p)}
                <select class="avail-select avail-${esc(p.availability || 'auto')}" data-avail="${p.id}" aria-label="Disponibilidad">
                  <option value="auto" ${(p.availability || 'auto') === 'auto' ? 'selected' : ''}>Según stock</option>
                  <option value="available" ${p.availability === 'available' ? 'selected' : ''}>Disponible (por llegar)</option>
                  <option value="soldout" ${p.availability === 'soldout' ? 'selected' : ''}>Agotado</option>
                </select></td>
              <td data-label="Estado">${p.active ? '<span class="badge approved">Publicado</span>' : '<span class="badge">Oculto</span>'}</td>
              <td class="num cell-actions"><div class="btn-row" style="justify-content:flex-end">
                <button class="btn sm" data-edit="${p.id}">Editar</button>
                <button class="btn sm ghost danger" data-del="${p.id}">Eliminar</button>
              </div></td>
            </tr>`).join('')}
        </tbody>
      </table></div>`
      : '<div class="empty">Aún no hay perfumes. Agrega el primero para armar tu catálogo.</div>'}`;
  $('#newPerfume').addEventListener('click', () => perfumeForm());
  $('#importPrices').addEventListener('click', priceImport);
  bindBrandLines(body, perfumes);
  bindShowcase(body);
  // Buscador: filtra las filas mientras escribes.
  const search = $('#catSearch', body);
  const applySearch = () => {
    catalogQuery = search.value;
    const words = catalogQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    $$('[data-row-id]', body).forEach((tr) => {
      const ok = words.every((w) => tr.dataset.search.includes(w));
      tr.hidden = !ok;
      if (ok) shown++;
    });
    $('#catCount', body).textContent = words.length ? `${shown} de ${perfumes.length}` : `${perfumes.length} perfumes`;
    $('#catNone', body).hidden = shown > 0;
    $('.table-wrap', body).hidden = shown === 0;
  };
  if (search) { search.addEventListener('input', applySearch); applySearch(); }
  $$('[data-best]', body).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const on = !b.classList.contains('on');
    await api(`/api/admin/perfumes/${b.dataset.best}/bestseller`, { method: 'PATCH', body: { bestseller: on } });
    toast(on ? 'Agregado a «Los más vendidos»' : 'Quitado de «Los más vendidos»');
    reloadCatalog(b.dataset.best);
  })));
  // Disponibilidad directa desde la tabla.
  $$('[data-avail]', body).forEach((sel) => sel.addEventListener('change', () => withBusy(null, async () => {
    await api(`/api/admin/perfumes/${sel.dataset.avail}/availability`, { method: 'PATCH', body: { availability: sel.value } });
    toast({ auto: 'Disponibilidad según stock', available: 'Marcado como disponible', soldout: 'Marcado como agotado' }[sel.value]);
    reloadCatalog(sel.dataset.avail);
  })));
  // Descuento directo desde la tabla.
  $$('[data-disc]', body).forEach((input) => input.addEventListener('change', () => withBusy(null, async () => {
    await api(`/api/admin/perfumes/${input.dataset.disc}/discount`, { method: 'PATCH', body: { discount_bs: input.value } });
    toast(Number(input.value) > 0 ? `Descuento de ${money(input.value)} aplicado` : 'Descuento quitado');
    reloadCatalog(input.dataset.disc);
  })));
  // Botones − / + del inventario y edición directa del número.
  $$('[data-stock-id]', body).forEach((box) => {
    const id = box.dataset.stockId;
    const save = (payload, btn) => withBusy(btn, async () => {
      await api(`/api/admin/perfumes/${id}/stock`, { method: 'PATCH', body: payload });
      reloadCatalog(id);
    });
    $$('[data-stock-add]', box).forEach((b) => b.addEventListener('click', () => save({ add: Number(b.dataset.stockAdd) }, b)));
    $('input', box).addEventListener('change', (e) => save({ stock: e.target.value }, null));
  });
  $$('[data-edit]', body).forEach((b) => b.addEventListener('click', () => perfumeForm(perfumes.find((p) => p.id === Number(b.dataset.edit)))));
  $$('[data-del]', body).forEach((b) => b.addEventListener('click', () => {
    if (!confirm('¿Eliminar este perfume del catálogo? Los pedidos existentes se conservan.')) return;
    withBusy(b, async () => {
      await api(`/api/admin/perfumes/${b.dataset.del}`, { method: 'DELETE' });
      toast('Perfume eliminado');
      reloadCatalog();
    });
  }));
}

function stockControl(p) {
  const state = p.stock == null ? '' : p.stock <= 0 ? 'out' : p.stock <= 3 ? 'low' : '';
  return `
    <div class="stock-ctl ${state}" data-stock-id="${p.id}">
      <button type="button" class="btn sm ghost" data-stock-add="-1" aria-label="Restar una unidad" ${p.stock == null || p.stock <= 0 ? 'disabled' : ''}>−</button>
      <input type="number" min="0" value="${p.stock ?? ''}" placeholder="∞" aria-label="Unidades en stock" title="Vacío = sin control de stock">
      <button type="button" class="btn sm ghost" data-stock-add="1" aria-label="Sumar una unidad">+</button>
    </div>`;
}

/* ---- Stock: inventario con precio de compra y reportes en Excel ---- */
async function adminStock(body) {
  const { perfumes, sales, purchases, writeoffs = [] } = await api('/api/admin/inventory');
  const today = new Date();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const monthStart = iso(new Date(today.getFullYear(), today.getMonth(), 1));
  const myPrice = (p) => p.store_price ?? p.suggested_price;
  const byId = Object.fromEntries(perfumes.map((p) => [p.id, p]));
  const totals = perfumes.reduce((t, p) => {
    if (p.stock != null) {
      t.units += p.stock;
      t.sale += p.stock * myPrice(p);
      // Lo que queda en stock se valora con el precio de su lote; lo que no tiene lote, con el precio de compra.
      const inLots = (p.lots || []).reduce((n, l) => n + l.remaining, 0);
      const lotCost = (p.lots || []).reduce((n, l) => n + l.remaining * l.unit_cost, 0);
      const rest = Math.max(0, p.stock - inLots);
      if (p.cost != null || !rest) {
        const cost = lotCost + rest * (p.cost || 0);
        t.cost += cost;
        t.profit += Math.max(0, p.stock) * myPrice(p) - cost;
      }
    }
    if (p.cost == null) t.noCost++;
    return t;
  }, { units: 0, cost: 0, sale: 0, profit: 0, noCost: 0 });

  body.innerHTML = `
    <div class="card report-card">
      <div>
        <div class="eyebrow" style="margin:0">Reporte en Excel</div>
        <h3 style="margin:0.3rem 0">Ventas, costos y ganancias por fecha</h3>
        <p class="small muted" style="margin:0">Incluye ventas de la página y ventas fuera de la página: resumen, ventas por perfume, detalle de cada venta e inventario actual. No cuenta los pedidos cancelados.</p>
      </div>
      <form class="report-form" id="reportForm">
        <div class="field"><label for="rp-from">Desde</label><input type="date" id="rp-from" name="from" value="${monthStart}" required></div>
        <div class="field"><label for="rp-to">Hasta</label><input type="date" id="rp-to" name="to" value="${iso(today)}" required></div>
        <div class="chips report-presets">
          <button type="button" class="chip" data-range="today">Hoy</button>
          <button type="button" class="chip" data-range="week">7 días</button>
          <button type="button" class="chip active" data-range="month">Este mes</button>
          <button type="button" class="chip" data-range="last">Mes pasado</button>
        </div>
        <button class="btn solid" type="submit">⬇ Descargar Excel</button>
      </form>
    </div>

    <div class="ops-grid">
      ${opCard({
        id: 'saleForm', kind: 'sale', eyebrow: 'Venta fuera de la página', title: 'Registrar una venta',
        help: 'Para lo que vendes en persona, por WhatsApp, etc. Puedes poner varios perfumes. Baja tu stock y entra en el reporte; no cambia el precio de la página ni las comisiones.',
        priceLabel: 'Precio venta c/u', dateName: 'sold_at', extra: '<div class="field"><label>Nota (opcional)</label><input name="note" maxlength="200" placeholder="Ej: cliente, en tienda, feria…"></div>',
        button: 'Registrar venta', perfumes, today: iso(today),
        history: [], historyTitle: '', priceKey: 'unit_price', delAttr: 'data-del-sale',
      })}
      ${opCard({
        id: 'buyForm', kind: 'buy', eyebrow: 'Compra de mercadería', title: 'Ingresar stock comprado',
        help: 'Registra lo que compraste: suma al stock y guarda el precio y la fecha de compra (salen en el Excel).',
        priceLabel: 'Precio compra c/u', dateName: 'purchased_at', extra: '<div class="field"><label>Proveedor (opcional)</label><input name="supplier" maxlength="120" placeholder="Ej: distribuidor, importadora…"></div>',
        button: 'Ingresar compra', perfumes, today: iso(today),
        history: purchases, historyTitle: 'Últimas compras', priceKey: 'unit_cost', delAttr: 'data-del-buy',
      })}
    </div>

    <div class="ops-grid">
      ${writeoffCard(perfumes, writeoffs, iso(today))}
      ${proformaCard(perfumes)}
    </div>

    <div class="card sales-history" id="salesHistory">
      <div class="sh-head">
        <div>
          <div class="eyebrow" style="margin:0">Todas las ventas</div>
          <h3 style="margin:0.3rem 0">Ventas registradas</h3>
          <p class="small muted" style="margin:0">Ventas de la página y fuera de la página (sin cancelados). Filtra por fechas, canal o perfume.</p>
        </div>
      </div>
      <div class="sh-filters">
        <div class="field" style="margin:0"><label for="sh-from">Desde</label><input type="date" id="sh-from" value="${monthStart}"></div>
        <div class="field" style="margin:0"><label for="sh-to">Hasta</label><input type="date" id="sh-to" value="${iso(today)}"></div>
        <div class="field sh-search" style="margin:0"><label for="sh-q">Buscar</label><input type="search" id="sh-q" placeholder="Perfume, cliente o nota (ej: scandal)"></div>
      </div>
      <div class="chips">
        <button type="button" class="chip" data-sh-range="today">Hoy</button>
        <button type="button" class="chip" data-sh-range="week">7 días</button>
        <button type="button" class="chip active" data-sh-range="month">Este mes</button>
        <button type="button" class="chip" data-sh-range="last">Mes pasado</button>
        <button type="button" class="chip" data-sh-range="all">Todo</button>
      </div>
      <div class="chips">
        <button type="button" class="chip active" data-sh-channel="">Todas</button>
        <button type="button" class="chip" data-sh-channel="web">Página</button>
        <button type="button" class="chip" data-sh-channel="manual">Fuera de la página</button>
      </div>
      <div id="shStats"></div>
      <div id="shList" class="small muted">Cargando…</div>
    </div>

    <details class="card activity-card" id="activityCard">
      <summary><span class="eyebrow" style="margin:0">Registro de movimientos</span> <span class="small muted">· todo lo que se vendió, devolvió, compró o borró</span></summary>
      <div id="activityList" class="small muted" style="margin-top:1rem">Cargando…</div>
    </details>

    <div class="stats">
      <div class="stat"><div class="lbl">Unidades en stock</div><div class="val">${totals.units}</div></div>
      <div class="stat"><div class="lbl">Invertido en stock (compra)</div><div class="val">${money(totals.cost)}</div></div>
      <div class="stat"><div class="lbl">Valor a mi precio de venta</div><div class="val">${money(totals.sale)}</div></div>
      <div class="stat"><div class="lbl">Ganancia si vendes todo</div><div class="val">${money(totals.profit)}</div></div>
    </div>
    ${totals.noCost ? `<p class="small muted">⚠ ${totals.noCost} ${totals.noCost === 1 ? 'perfume no tiene' : 'perfumes no tienen'} precio de compra. Complétalo para calcular bien las ganancias.</p>` : ''}

    <div class="section-head" style="margin-top:1.5rem"><h2>Inventario</h2><input type="search" id="stockSearch" placeholder="Buscar perfume…" style="max-width:260px"></div>
    ${perfumes.length ? `
      <div class="table-wrap"><table class="stack stock-table">
        <thead><tr><th>Perfume</th><th class="num">Stock</th><th class="num">Precio compra</th><th class="num">Mi precio venta</th><th class="num">Ganancia c/u</th><th class="num">Precio en la página</th><th class="num">Vendidos</th></tr></thead>
        <tbody>
          ${perfumes.map((p) => `
            <tr data-row="${p.id}" data-search="${esc(`${p.brand || ''} ${p.name}`.toLowerCase())}">
              <td class="cell-title"><strong>${esc(p.name)}</strong><div class="small muted">${esc(p.brand || '')}${p.size_ml ? ` · ${p.size_ml} ml` : ''}${p.active ? '' : ' · Oculto'}</div>${p.last_purchase ? `<div class="small muted">Última compra: ${fmtDay(p.last_purchase)}</div>` : ''}
                ${p.lots?.length ? `<div class="lots">${p.lots.map((l) => `<span class="lot" title="Comprado el ${fmtDay(l.purchased_at)}">${l.remaining} a ${money(l.unit_cost)} <em>· gana ${money(myPrice(p) - l.unit_cost)}</em></span>`).join('')}</div>` : ''}</td>
              <td class="num" data-label="Stock"><input class="inv-input" type="number" min="0" step="1" data-field="stock" value="${p.stock ?? ''}" placeholder="∞"></td>
              <td class="num" data-label="Precio compra"><input class="inv-input" type="number" min="0" step="0.01" data-field="cost" value="${p.cost ?? ''}" placeholder="—"></td>
              <td class="num" data-label="Mi precio venta"><input class="inv-input" type="number" min="0" step="0.01" data-field="store_price" value="${p.store_price ?? ''}" placeholder="${p.suggested_price}"></td>
              <td class="num" data-label="Ganancia c/u" data-profit>${profitCell(p.cost, myPrice(p))}</td>
              <td class="num muted" data-label="Precio en la página">${money(p.suggested_price)}</td>
              <td class="num muted" data-label="Vendidos" title="En la página · fuera de la página">${p.sold_web} · ${p.sold_outside}</td>
            </tr>`).join('')}
        </tbody>
      </table></div>
      <p class="small muted">Los cambios se guardan solos al salir de cada casilla. <strong>Mi precio venta</strong> es tu precio propio: no cambia el precio de la página (si lo dejas vacío se usa el de la página). Ganancia c/u = mi precio de venta − precio de compra (el último). Debajo de cada perfume ves sus <strong>lotes</strong>: cuántas unidades quedan de cada compra, a qué precio y cuánto ganas con cada una. Al vender se usan primero las unidades del lote más antiguo y la ganancia se calcula con el precio real de ese lote. "Vendidos" = en la página · fuera de la página.</p>`
      : '<div class="empty">Aún no hay perfumes. Agrégalos en la pestaña Catálogo.</div>'}`;

  // Guardar cada casilla al cambiarla.
  $$('.inv-input', body).forEach((input) => input.addEventListener('change', async () => {
    const row = input.closest('tr');
    try {
      const { perfume } = await api(`/api/admin/perfumes/${row.dataset.row}/inventory`, { method: 'PATCH', body: { [input.dataset.field]: input.value } });
      $('[data-profit]', row).innerHTML = profitCell(perfume.cost, perfume.store_price ?? perfume.suggested_price);
      input.classList.add('saved');
      setTimeout(() => input.classList.remove('saved'), 900);
    } catch (err) {
      toast(err.message, true);
    }
  }));
  $('#stockSearch', body)?.addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    $$('[data-row]', body).forEach((tr) => { tr.hidden = q && !tr.dataset.search.includes(q); });
  });

  // Formularios de venta y compra con varios perfumes.
  bindOpForm($('#saleForm', body), {
    defaultPrice: (p) => myPrice(p), url: '/api/admin/manual-sales', priceKey: 'unit_price', done: 'Venta registrada', reload: () => adminStock(body),
  }, byId);
  bindOpForm($('#buyForm', body), {
    defaultPrice: (p) => p.cost ?? '', url: '/api/admin/purchases', priceKey: 'unit_cost', done: 'Compra ingresada al stock', reload: () => adminStock(body),
  }, byId);
  bindWriteoff(body, byId, () => adminStock(body));
  bindProforma(body, byId);
  const delOp = (attr, url, question, done) => $$(`[${attr}]`, body).forEach((b) => b.addEventListener('click', () => {
    if (!confirm(question)) return;
    withBusy(b, async () => {
      await api(`${url}/${b.getAttribute(attr)}`, { method: 'DELETE' });
      toast(done);
      adminStock(body);
    });
  }));
  // Todas las ventas registradas, con filtro de fechas, canal y búsqueda.
  const shFrom = $('#sh-from', body);
  const shTo = $('#sh-to', body);
  const shQ = $('#sh-q', body);
  let shChannel = '';
  let shData = [];
  const drawSales = () => {
    const list = shData.filter((x) => !shChannel || x.kind === shChannel);
    const box = $('#shList', body);
    const sum = (f) => list.reduce((n, x) => n + x.lines.reduce((t, l) => t + f(l), 0), 0);
    const total = sum((l) => l.qty * l.price);
    const units = sum((l) => l.qty);
    const known = list.flatMap((x) => x.lines).filter((l) => l.cost != null);
    const profit = known.reduce((n, l) => n + l.qty * (l.price - l.cost), 0);
    $('#shStats', body).innerHTML = `
      <div class="sh-stats">
        <div><span>Ventas</span><strong>${list.length}</strong></div>
        <div><span>Unidades</span><strong>${units}</strong></div>
        <div><span>Total vendido</span><strong>${money(total)}</strong></div>
        <div><span>Ganancia${known.length < list.flatMap((x) => x.lines).length ? ' *' : ''}</span><strong>${money(profit)}</strong></div>
      </div>
      ${known.length < list.flatMap((x) => x.lines).length ? '<p class="small muted" style="margin:0 0 0.6rem">* Sin contar los perfumes que no tienen precio de compra.</p>' : ''}`;
    if (!list.length) { box.innerHTML = '<div class="empty" style="padding:1.5rem">No hay ventas con ese filtro.</div>'; return; }
    box.innerHTML = `
      <ul class="op-history sales-list">
        ${list.map((x, i) => `<li>
          <div>
            <strong>${fmtDay(x.date)}</strong>${x.time ? ` <span class="muted">${x.time}</span>` : ''}
            <span class="sh-chan ${x.kind}">${esc(x.channel)}</span>
            <span class="muted">· ${esc(x.ref)}</span>${x.who ? ` · <span class="muted">${esc(x.who)}</span>` : ''}
            ${x.kind === 'web' ? `<span class="badge ${x.paid ? 'approved' : ''}" style="margin-left:0.3rem">${x.paid ? 'Pagado' : 'Pago pendiente'}</span>` : ''}
            <div class="small muted">${x.lines.map((l) => `${l.qty} × ${esc(l.name)} · ${money(l.price)}`).join('<br>')}</div>
          </div>
          <div class="op-hist-right"><strong>${money(x.lines.reduce((n, l) => n + l.qty * l.price, 0))}</strong>
            <button type="button" class="btn sm ghost" data-sh-ret="${i}">↩ Devolución</button></div>
        </li>`).join('')}
      </ul>`;
    $$('[data-sh-ret]', box).forEach((b) => b.addEventListener('click', () => {
      const x = list[Number(b.dataset.shRet)];
      returnModal({
        title: `Devolución · ${x.ref} del ${fmtDay(x.date)}`,
        lines: x.lines.map((l) => ({ id: l.id, name: l.name, qty: l.qty, price: l.price })),
        action: async (items, password, note) => {
          if (x.kind === 'web') {
            await api(`/api/orders/${x.id}/return`, { method: 'POST', body: { items: items.map((it) => ({ item_id: it.id, quantity: it.quantity })), password, note } });
          } else {
            await api('/api/admin/manual-sales/return', { method: 'POST', body: { items, password } });
          }
          toast('Devolución registrada: las unidades volvieron al stock');
          adminStock(body);
        },
      });
    }));
  };
  const loadSales = async () => {
    const qs = new URLSearchParams();
    if (shFrom.value) qs.set('from', shFrom.value);
    if (shTo.value) qs.set('to', shTo.value);
    if (shQ.value.trim()) qs.set('q', shQ.value.trim());
    shData = (await api(`/api/admin/sales?${qs}`)).sales;
    drawSales();
  };
  $$('[data-sh-range]', body).forEach((chip) => chip.addEventListener('click', () => {
    const d = new Date();
    let from = new Date(d), to = new Date(d);
    const r = chip.dataset.shRange;
    if (r === 'week') from.setDate(d.getDate() - 6);
    if (r === 'month') from = new Date(d.getFullYear(), d.getMonth(), 1);
    if (r === 'last') { from = new Date(d.getFullYear(), d.getMonth() - 1, 1); to = new Date(d.getFullYear(), d.getMonth(), 0); }
    shFrom.value = r === 'all' ? '' : iso(from);
    shTo.value = r === 'all' ? '' : iso(to);
    $$('[data-sh-range]', body).forEach((c) => c.classList.toggle('active', c === chip));
    loadSales();
  }));
  $$('[data-sh-channel]', body).forEach((chip) => chip.addEventListener('click', () => {
    shChannel = chip.dataset.shChannel;
    $$('[data-sh-channel]', body).forEach((c) => c.classList.toggle('active', c === chip));
    drawSales();
  }));
  [shFrom, shTo].forEach((el) => el.addEventListener('change', () => {
    $$('[data-sh-range]', body).forEach((c) => c.classList.remove('active'));
    loadSales();
  }));
  let shTimer;
  shQ.addEventListener('input', () => { clearTimeout(shTimer); shTimer = setTimeout(loadSales, 300); });
  loadSales();

  // Registro de movimientos (se carga al abrirlo).
  $('#activityCard', body).addEventListener('toggle', async (e) => {
    if (!e.target.open) return;
    const { activity } = await api('/api/admin/activity');
    $('#activityList', body).innerHTML = activity.length
      ? `<ul class="activity-list">${activity.map((a) => `<li><span class="act-when">${fmtDay(a.at.slice(0, 10))} ${a.at.slice(11, 16)}</span>
          <span class="act-tag act-${esc(a.action.split(' ')[0])}${a.action.includes('borrad') ? ' act-del' : ''}">${esc(a.action)}</span>
          <span class="act-detail">${esc(a.detail)}</span>${a.amount != null ? `<strong class="act-amount">${money(a.amount)}</strong>` : ''}</li>`).join('')}</ul>`
      : 'Aún no hay movimientos registrados (empiezan a guardarse desde esta versión).';
  });
  delOp('data-del-buy', '/api/admin/purchases', '¿Borrar esta compra completa? Esas unidades se restan del stock.', 'Compra borrada');

  // Rangos rápidos de fechas.
  const form = $('#reportForm', body);
  $$('[data-range]', body).forEach((chip) => chip.addEventListener('click', () => {
    const d = new Date();
    let from = new Date(d), to = new Date(d);
    if (chip.dataset.range === 'week') from.setDate(d.getDate() - 6);
    if (chip.dataset.range === 'month') from = new Date(d.getFullYear(), d.getMonth(), 1);
    if (chip.dataset.range === 'last') { from = new Date(d.getFullYear(), d.getMonth() - 1, 1); to = new Date(d.getFullYear(), d.getMonth(), 0); }
    form.from.value = iso(from);
    form.to.value = iso(to);
    $$('[data-range]', body).forEach((c) => c.classList.toggle('active', c === chip));
  }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (form.from.value > form.to.value) { toast('La fecha "Desde" debe ser antes de "Hasta"', true); return; }
    withBusy(e.submitter, async () => {
      const res = await fetch(`/api/admin/report?from=${form.from.value}&to=${form.to.value}`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'No se pudo generar el reporte');
      const blob = await res.blob();
      const fileName = `reporte-distinto-${form.from.value}-a-${form.to.value}.xlsx`;
      // En la app de Android el archivo se guarda en Descargas del celular.
      if (window.DistintoApp?.saveFile) {
        const b64 = await new Promise((ok, fail) => {
          const r = new FileReader();
          r.onload = () => ok(String(r.result).split(',')[1]);
          r.onerror = fail;
          r.readAsDataURL(blob);
        });
        window.DistintoApp.saveFile(fileName, blob.type || 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64);
        return;
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Reporte descargado');
    });
  });
}

// Tarjeta de venta o compra con filas de perfumes (se pueden agregar varias).
function opCard({ id, kind, eyebrow, title, help, priceLabel, dateName, extra, button, perfumes, today, history, historyTitle, priceKey, delAttr }) {
  if (!perfumes.length) return '';
  const options = perfumes.map((p) => `<option value="${p.id}">${esc([p.brand, p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · '))}${p.stock != null ? ` (stock: ${p.stock})` : ''}</option>`).join('');
  return `
    <div class="card op-card op-${kind}">
      <div>
        <div class="eyebrow" style="margin:0">${eyebrow}</div>
        <h3 style="margin:0.3rem 0">${title}</h3>
        <p class="small muted" style="margin:0">${help}</p>
      </div>
      <form class="op-form" id="${id}">
        <template data-line-tpl>
          <div class="op-line">
            <select data-l="perfume_id" required aria-label="Perfume"><option value="">Elige un perfume…</option>${options}</select>
            <input data-l="quantity" type="number" min="1" step="1" value="1" required aria-label="Cantidad" placeholder="Cant.">
            <input data-l="${priceKey}" type="number" min="0" step="0.01" required aria-label="${priceLabel}" placeholder="${priceLabel}">
            <span class="op-sub muted small" data-sub></span>
            <button type="button" class="btn sm ghost danger" data-remove-line aria-label="Quitar">×</button>
          </div>
        </template>
        <div class="op-head small muted"><span>Perfume</span><span>Cant.</span><span>${priceLabel} (Bs)</span><span>Subtotal</span><span></span></div>
        <div class="op-lines" data-lines></div>
        <button type="button" class="btn sm" data-add-line>+ Agregar otro perfume</button>
        <div class="op-foot">
          <div class="field"><label>Fecha</label><input type="date" name="${dateName}" value="${today}" required></div>
          ${extra}
          <div class="op-total"><span class="muted small">Total</span><strong data-total>${money(0)}</strong></div>
          <button class="btn solid" type="submit">${button}</button>
        </div>
      </form>
      ${history.length ? `
        <details class="sale-history">
          <summary class="small">${historyTitle} (${history.length})</summary>
          <ul class="op-history">
            ${history.map((h) => `<li>
              <div><strong>${fmtDay(h.date)}</strong>${h.note ? ` · <span class="muted">${esc(h.note)}</span>` : ''}
                <div class="small muted">${h.lines.map((l) => `${l.quantity} × ${esc(l.perfume_name)} · ${money(l[priceKey])}`).join('<br>')}</div></div>
              <div class="op-hist-right"><strong>${money(h.lines.reduce((n, l) => n + l.quantity * l[priceKey], 0))}</strong>
                <button type="button" class="btn sm ghost${kind === 'sale' ? '' : ' danger'}" ${delAttr}="${h.id}" aria-label="${kind === 'sale' ? 'Devolución' : 'Borrar'}">${kind === 'sale' ? '↩ Devolución' : '×'}</button></div>
            </li>`).join('')}
          </ul>
        </details>` : ''}
    </div>`;
}

function bindOpForm(form, { defaultPrice, url, priceKey, done, reload }, byId) {
  if (!form) return;
  const box = $('[data-lines]', form);
  const tpl = $('[data-line-tpl]', form);
  const refresh = () => {
    let total = 0;
    $$('.op-line', box).forEach((line) => {
      const sub = (Number($('[data-l="quantity"]', line).value) || 0) * (Number($(`[data-l="${priceKey}"]`, line).value) || 0);
      total += sub;
      $('[data-sub]', line).textContent = sub ? money(sub) : '';
    });
    $('[data-total]', form).textContent = money(total);
    $$('[data-remove-line]', box).forEach((b) => { b.disabled = $$('.op-line', box).length === 1; });
  };
  const addLine = () => {
    box.append(tpl.content.cloneNode(true));
    const line = box.lastElementChild;
    $('[data-l="perfume_id"]', line).addEventListener('change', (e) => {
      const p = byId[e.target.value];
      $(`[data-l="${priceKey}"]`, line).value = p ? defaultPrice(p) : '';
      refresh();
    });
    $$('input', line).forEach((i) => i.addEventListener('input', refresh));
    $('[data-remove-line]', line).addEventListener('click', () => { line.remove(); refresh(); });
    refresh();
  };
  $('[data-add-line]', form).addEventListener('click', addLine);
  addLine();
  // Para cargar filas desde otro lugar (por ejemplo, una proforma que el cliente aceptó).
  form._fill = (items) => {
    box.innerHTML = '';
    for (const it of items) {
      addLine();
      const line = box.lastElementChild;
      const sel = $('[data-l="perfume_id"]', line);
      sel.value = String(it.perfume_id);
      sel._ppSync?.();
      $('[data-l="quantity"]', line).value = it.quantity;
      $(`[data-l="${priceKey}"]`, line).value = it.price;
    }
    if (!items.length) addLine();
    refresh();
  };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const items = $$('.op-line', box).map((line) => Object.fromEntries($$('[data-l]', line).map((el) => [el.dataset.l, el.value])));
    const ids = items.map((it) => it.perfume_id);
    if (new Set(ids).size !== ids.length) { toast('Ese perfume ya está en otra fila: súmalo en la cantidad', true); return; }
    const btn = e.submitter;
    btn.disabled = true;
    api(url, { method: 'POST', body: { ...formData(form), items } })
      .then((res) => {
        const lines = items.map((it) => {
          const p = byId[it.perfume_id];
          return `<li><span>${it.quantity} × ${esc(p ? [p.brand, p.name].filter(Boolean).join(' · ') : '')}</span><span>${money(Number(it[priceKey]) || 0)} c/u</span></li>`;
        }).join('');
        openModal(`
          <div class="op-result ok">
            <div class="paid-check">✓</div>
            <h3>${esc(done)}</h3>
            <p class="small muted">Fecha: <strong style="color:var(--fg)">${fmtDay(form.querySelector('input[type="date"]').value)}</strong></p>
            <ul class="order-items">${lines}</ul>
            ${res.warnings?.length ? `<div class="op-warn">⚠ ${res.warnings.map(esc).join('<br>⚠ ')}</div>` : ''}
            <button class="btn solid" type="button" id="opOk">Listo</button>
          </div>`);
        $('#opOk').addEventListener('click', closeModal);
        reload();
      })
      .catch((err) => {
        openModal(`
          <div class="op-result bad">
            <div class="paid-check">!</div>
            <h3>No se guardó</h3>
            <p>${esc(err.message)}</p>
            <p class="small muted">Lo que escribiste sigue en el formulario: corrígelo y vuelve a intentar.</p>
            <button class="btn solid" type="button" id="opOk">Entendido</button>
          </div>`);
        $('#opOk').addEventListener('click', closeModal);
      })
      .finally(() => { btn.disabled = false; });
  });
}

function profitCell(cost, price) {
  if (cost == null) return '<span class="muted">—</span>';
  const profit = price - cost;
  return `<strong class="${profit < 0 ? 'neg' : ''}">${money(profit)}</strong>`;
}

function perfumeForm(p = {}) {
  const editing = Boolean(p.id);
  const root = openModal(`
    <div class="eyebrow">${editing ? 'Editar' : 'Nuevo'} perfume</div>
    <h3>${editing ? esc(p.name) : 'Agregar al catálogo'}</h3>
    <form class="form" id="perfumeForm">
      <div class="form-grid">
        <div class="field"><label for="p-name">Nombre *</label><input id="p-name" name="name" required value="${esc(p.name || '')}"></div>
        <div class="field"><label for="p-brand">Marca</label><input id="p-brand" name="brand" value="${esc(p.brand || '')}"></div>
        <div class="field"><label for="p-cat">Categoría</label>
          <select id="p-cat" name="category">
            <option value="">—</option>
            ${CATEGORIES.map((c) => `<option ${p.category === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label for="p-size">Tamaño (ml)</label><input id="p-size" name="size_ml" type="number" min="1" value="${esc(p.size_ml || '')}"></div>
        <div class="field"><label for="p-price">Precio de venta (Bs) *</label><input id="p-price" name="suggested_price" type="number" min="0" step="0.01" required value="${esc(p.suggested_price ?? '')}"></div>
        <div class="field"><label for="p-disc">Descuento (Bs)</label><input id="p-disc" name="discount_bs" type="number" min="0" step="0.01" value="${p.discount_bs > 0 ? esc(p.discount_bs) : ''}" placeholder="Ej: 50">
          <span class="small muted" id="p-final"></span></div>
        <input type="hidden" name="commission" value="${esc(p.commission ?? 0)}">
        <div class="field"><label for="p-cost">Precio de compra (Bs)</label><input id="p-cost" name="cost" type="number" min="0" step="0.01" value="${esc(p.cost ?? '')}" placeholder="Solo lo ves tú"></div>
        <div class="field"><label for="p-stock">Unidades en stock</label><input id="p-stock" name="stock" type="number" min="0" step="1" value="${esc(p.stock ?? '')}" placeholder="Ej: 10">
          <span class="small muted">Baja sola con cada pedido. Déjalo vacío si no quieres controlar el stock.</span></div>
        <div class="field full"><label for="p-desc">Descripción / notas olfativas</label><textarea id="p-desc" name="description">${esc(p.description || '')}</textarea></div>
        <div class="field full">
          <label for="p-img">Imagen (URL o sube un archivo)</label>
          <input id="p-img" name="image" placeholder="https://…" value="${esc(p.image || '')}">
          <input type="file" id="p-file" accept="image/png,image/jpeg,image/webp,image/gif">
          <img class="img-preview" id="p-preview" ${p.image ? `src="${esc(p.image)}"` : 'hidden'} alt="Vista previa">
        </div>
        <label class="checkbox field full"><input type="checkbox" name="active" ${p.active === 0 ? '' : 'checked'}> Publicado (visible en el catálogo)</label>
        <label class="checkbox field full"><input type="checkbox" name="bestseller" ${p.bestseller ? 'checked' : ''}> ★ Mostrar en «Los más vendidos» del inicio</label>
        <div class="field full decant-box">
          <label class="checkbox"><input type="checkbox" name="decants_on" id="p-dec-on" ${p.decants_on ? 'checked' : ''}> 💧 Vender este perfume en decants</label>
          <div class="decant-rows" id="p-dec-rows" ${p.decants_on ? '' : 'hidden'}>
            <div class="small muted">Pon el precio de cada tamaño que vendas de este perfume. Deja vacío el precio de los que no vendas. El frasco sellado se sigue vendiendo con su precio normal.</div>
            <div id="p-dec-list"></div>
            <button type="button" class="btn sm" id="p-dec-add">+ Agregar presentación</button>
          </div>
        </div>
        <div class="field full presale-field"><label class="checkbox"><input type="checkbox" id="p-presale" ${p.presale ? 'checked' : ''}> ⏳ En preventa</label>
          <span class="small muted">Sale arriba en el inicio con el contador. El precio no se muestra hasta el ${esc(presaleDay())}: si todavía no lo sabes, déjalo vacío y ponlo antes de esa fecha. Se puede pedir aunque no tenga stock.</span></div>
        <div class="field full"><label for="p-avail">Disponibilidad</label>
          <select id="p-avail" name="availability">
            <option value="auto" ${(p.availability || 'auto') === 'auto' ? 'selected' : ''}>Según stock (se agota sola al llegar a 0)</option>
            <option value="available" ${p.availability === 'available' ? 'selected' : ''}>Disponible aunque no haya stock (por llegar)</option>
            <option value="soldout" ${p.availability === 'soldout' ? 'selected' : ''}>Agotado (no se puede pedir)</option>
          </select></div>
      </div>
      <div class="btn-row">
        <button class="btn solid" type="submit">${editing ? 'Guardar cambios' : 'Agregar perfume'}</button>
        <button class="btn ghost" type="button" id="cancelPerfume">Cancelar</button>
      </div>
    </form>`);

  // Decants: filas de ml + precio.
  const decList = $('#p-dec-list', root);
  let decants = [];
  try { decants = JSON.parse(p.decants || '[]'); } catch { decants = []; }
  const decRow = (d = {}) => {
    const row = document.createElement('div');
    row.className = 'decant-row';
    row.innerHTML = `
      <div class="field"><label>ml</label><input type="number" min="1" max="200" step="0.5" data-dml value="${esc(d.ml ?? '')}" placeholder="Ej: 5"></div>
      <div class="field"><label>Precio (Bs)</label><input type="number" min="0" step="0.01" data-dprice value="${esc(d.price ?? '')}" placeholder="Ej: 50"></div>
      <button type="button" class="btn sm ghost danger" aria-label="Quitar">×</button>`;
    $('button', row).addEventListener('click', () => row.remove());
    decList.append(row);
  };
  // Tamaños de decant que vende la tienda: siempre aparecen; los que no tienen precio no se publican.
  const DECANT_SIZES = [4, 5, 10, 20];
  const savedMl = new Set(decants.map((d) => Number(d.ml)));
  [...decants, ...DECANT_SIZES.filter((ml) => !savedMl.has(ml)).map((ml) => ({ ml }))]
    .sort((a, b) => Number(a.ml) - Number(b.ml))
    .forEach(decRow);
  $('#p-dec-add', root).addEventListener('click', () => decRow());
  $('#p-dec-on', root).addEventListener('change', (e) => { $('#p-dec-rows', root).hidden = !e.target.checked; });
  // Vista previa del precio con descuento.
  const showFinal = () => {
    const price = Number($('#p-price', root).value) || 0;
    const off = Math.max(0, Number($('#p-disc', root).value) || 0);
    $('#p-final', root).innerHTML = !off || !price
      ? 'Monto que se resta al precio. Déjalo vacío o en 0 si no tiene descuento.'
      : off >= price
        ? '<span class="bf-red">El descuento debe ser menor que el precio.</span>'
        : `Precio final: <strong class="bf-red">${money(price - off)}</strong> · en el catálogo sale la etiqueta <strong class="bf-red">OFERTA</strong> con el precio anterior tachado`;
  };
  $('#p-price', root).addEventListener('input', showFinal);
  $('#p-disc', root).addEventListener('input', showFinal);
  // En preventa el precio puede quedar vacío por ahora.
  const syncPresale = () => { $('#p-price', root).required = !$('#p-presale', root).checked; };
  $('#p-presale', root).addEventListener('change', syncPresale);
  syncPresale();
  showFinal();
  const imgInput = $('#p-img', root);
  const preview = $('#p-preview', root);
  imgInput.addEventListener('input', () => {
    preview.hidden = !imgInput.value;
    if (imgInput.value) preview.src = imgInput.value;
  });
  $('#p-file', root).addEventListener('change', (e) => {
    withBusy(null, async () => {
      const data = await readImageFile(e.target.files[0]);
      const { url } = await api('/api/admin/upload', { method: 'POST', body: { data } });
      imgInput.value = url;
      preview.src = url;
      preview.hidden = false;
      toast('Imagen subida');
    });
  });
  $('#cancelPerfume', root).addEventListener('click', closeModal);
  $('#perfumeForm', root).addEventListener('submit', (e) => {
    e.preventDefault();
    const data = formData(e.target);
    data.active = e.target.active.checked;
    data.bestseller = e.target.bestseller.checked;
    data.decants_on = e.target.decants_on.checked;
    data.decants = $$('.decant-row', e.target)
      .map((r) => ({ ml: $('[data-dml]', r).value, price: $('[data-dprice]', r).value }))
      // Una fila sin precio (por ejemplo la de 10 ml que viene puesta) se ignora en vez de bloquear el guardado.
      .filter((d) => d.price !== '' && Number(d.price) > 0);
    if (data.decants_on && !data.decants.some((d) => d.ml && d.price)) { toast('Pon al menos un decant con sus ml y su precio', true); return; }
    const presale = $('#p-presale', e.target).checked;
    if (presale && data.suggested_price === '') data.suggested_price = 0;
    withBusy(e.submitter, async () => {
      const { perfume } = await api(editing ? `/api/admin/perfumes/${p.id}` : '/api/admin/perfumes', { method: editing ? 'PUT' : 'POST', body: data });
      if (presale !== Boolean(p.presale)) await api(`/api/admin/perfumes/${perfume.id}/showcase`, { method: 'PATCH', body: { list: 'presale', on: presale } });
      closeModal();
      toast(editing ? 'Perfume actualizado' : presale ? 'Perfume agregado a la preventa ⏳' : 'Perfume agregado');
      reloadCatalog(perfume.id);
    });
  });
}

async function adminOrders(body, _s, filter = '', source = '') {
  const qs = new URLSearchParams();
  if (filter) qs.set('status', filter);
  if (source) qs.set('source', source);
  const { orders, statuses } = await api(`/api/orders?${qs}`);
  const reload = () => {
    // Actualiza también el contador de la pestaña "Pedidos (n)".
    api('/api/admin/summary').then((sum) => {
      const tab = $('[data-tab="pedidos"]');
      if (tab) tab.textContent = `Pedidos${sum.openOrders ? ` (${sum.openOrders})` : ''}`;
    }).catch(() => {});
    return adminOrders(body, null, filter, source);
  };
  body.innerHTML = `
    ${orderFilterBar(statuses, filter)}
    ${orders.length ? `
      <div class="bulk-bar">
        <label class="checkbox"><input type="checkbox" id="pickAll"> Seleccionar todos los de esta lista</label>
        <button class="btn sm danger" id="deletePicked" disabled>Eliminar seleccionados</button>
      </div>
      <div class="orders">${orders.map((o) => orderCard(o, { admin: true, statuses })).join('')}</div>`
      : '<div class="empty">No hay pedidos en esta lista.</div>'}`;
  const picks = $$('[data-pick]', body);
  const picked = () => picks.filter((c) => c.checked).map((c) => Number(c.dataset.pick));
  const refreshBulk = () => {
    const n = picked().length;
    const btn = $('#deletePicked', body);
    if (!btn) return;
    btn.disabled = !n;
    btn.textContent = n ? `Eliminar seleccionados (${n})` : 'Eliminar seleccionados';
    $('#pickAll', body).checked = n > 0 && n === picks.length;
  };
  picks.forEach((c) => c.addEventListener('change', refreshBulk));
  $('#pickAll', body)?.addEventListener('change', (e) => { picks.forEach((c) => { c.checked = e.target.checked; }); refreshBulk(); });
  $('#deletePicked', body)?.addEventListener('click', () => {
    const ids = picked();
    if (!ids.length) return;
    confirmWithPassword({
      title: `Eliminar ${ids.length} pedido(s)`,
      message: 'Se borran por completo y no se puede deshacer. Si no fueron entregados, las unidades vuelven al stock.',
      button: 'Eliminar',
      action: async (password) => {
        const { deleted } = await api('/api/admin/orders/delete', { method: 'POST', body: { ids, password } });
        toast(`${deleted} pedido(s) eliminado(s)`);
        reload();
      },
    });
  });
  $$('[data-delete-order]', body).forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.deleteOrder;
    confirmWithPassword({
      title: `Eliminar el pedido #${id}`,
      message: 'Se borra por completo y no se puede deshacer. Si te devolvieron solo algunos perfumes, usa "Devolución".',
      button: 'Eliminar',
      action: async (password) => {
        await api(`/api/orders/${id}`, { method: 'DELETE', body: { password } });
        toast(`Pedido #${id} eliminado`);
        reload();
      },
    });
  }));
  $$('[data-coupon]', body).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const o = orders.find((x) => x.id === Number(b.dataset.coupon));
    const { codes } = await api('/api/admin/raffle/codes', { method: 'POST', body: { count: 1, order_id: o.id, note: o.client_name } });
    showCodes(codes, o.client_phone, o.client_name);
  })));
  $$('[data-return-order]', body).forEach((b) => b.addEventListener('click', () => {
    const o = orders.find((x) => x.id === Number(b.dataset.returnOrder));
    returnModal({
      title: `Devolución · Pedido #${o.id}`,
      lines: o.items.map((it) => ({ id: it.id, name: it.perfume_name, qty: it.quantity, price: it.unit_price })),
      action: async (items, password, note) => {
        const { full } = await api(`/api/orders/${o.id}/return`, { method: 'POST', body: { items: items.map((it) => ({ item_id: it.id, quantity: it.quantity })), password, note } });
        toast(full ? `Pedido #${o.id} devuelto completo (quedó cancelado)` : `Devolución registrada en el pedido #${o.id}`);
        reload();
      },
    });
  }));
  $$('[data-source]', body).forEach((c) => c.addEventListener('click', () => adminOrders(body, null, filter, c.dataset.source)));
  $$('[data-filter]', body).forEach((c) => c.addEventListener('click', () => adminOrders(body, null, c.dataset.filter, source)));
  $$('[data-detail]', body).forEach((b) => b.addEventListener('click', () => withBusy(b, () => showOrderHistory(b.dataset.detail))));
  $$('[data-pay]', body).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    const { email } = await api(`/api/orders/${b.dataset.pay}/payment`, { method: 'PATCH', body: { payment_status: b.dataset.payTo } });
    toast(b.dataset.payTo === 'pagado' ? `Pago del pedido #${b.dataset.pay} confirmado${emailNote(email)}` : 'Pago marcado como pendiente');
    emailWarning(email);
    reload();
  })));
  $$('[data-save-status]', body).forEach((b) => b.addEventListener('click', () => {
    const id = b.dataset.saveStatus;
    const status = $(`[data-status="${id}"]`, body).value;
    const root = openModal(`
      <div class="eyebrow">Pedido #${esc(id)}</div>
      <h3>Cambiar estado a ${badge(status)}</h3>
      <form class="form" id="statusForm">
        <div class="field"><label for="s-note">Nota (la verá el cliente, opcional)</label><textarea id="s-note" name="note" placeholder="Ej: sale hoy por la tarde, número de guía…"></textarea></div>
        <div class="btn-row"><button class="btn solid" type="submit">Confirmar</button><button class="btn ghost" type="button" id="cancelStatus">Cancelar</button></div>
      </form>`);
    $('#cancelStatus', root).addEventListener('click', closeModal);
    $('#statusForm', root).addEventListener('submit', (e) => {
      e.preventDefault();
      withBusy(e.submitter, async () => {
        const { email } = await api(`/api/orders/${id}/status`, { method: 'PATCH', body: { status, note: e.target.note.value } });
        closeModal();
        toast(`Pedido #${id}: ${STATUS_LABELS[status]}${emailNote(email)}`);
        emailWarning(email);
        reload();
      });
    });
  }));
}

// Tarjeta "Ver en el celular": enlace público (COMPARTIR.bat) y direcciones de la red local.
async function renderShareCard(card) {
  if (!card.isConnected) return;
  let share;
  try { share = await api('/api/admin/share'); } catch { return; }
  const linkRow = (url) => `
    <div class="share-link">
      <code>${esc(url)}</code>
      <div class="btn-row">
        <button class="btn sm" data-copy="${esc(url)}">Copiar</button>
        <a class="btn sm" href="${esc(`https://wa.me/?text=${encodeURIComponent(`Distinto SCZ: ${url}`)}`)}" target="_blank" rel="noopener">Enviar por WhatsApp</a>
      </div>
    </div>`;
  let publicPart;
  if (share.public) {
    publicPart = `
      <p class="small muted" style="margin:0">Ábrelo en cualquier celular, con Wi-Fi o datos móviles. Puedes mandárselo a tus clientes.
        Funciona mientras la ventana negra esté abierta y cambia cada vez que abres <strong style="color:var(--fg)">COMPARTIR.bat</strong>.</p>
      ${linkRow(share.public)}`;
  } else if (share.sharing) {
    publicPart = '<p class="muted" style="margin:0">Creando el enlace público… espera unos segundos.</p>';
    setTimeout(() => renderShareCard(card), 3000);
  } else {
    publicPart = `
      <p class="small muted" style="margin:0">Para abrir la página desde cualquier celular (aunque no esté en tu Wi-Fi), cierra la ventana negra
        y enciende la página con <strong style="color:var(--fg)">COMPARTIR.bat</strong> en lugar de INICIAR.bat. Aquí aparecerá el enlace.</p>`;
  }
  card.innerHTML = `
    <div class="eyebrow" style="margin:0">Ver en el celular</div>
    <h3 style="margin:0">Enlace público</h3>
    ${publicPart}
    ${share.lan.length ? `
      <details class="share-lan">
        <summary class="small muted">Dirección en tu red Wi-Fi (solo funciona si el celular está en la misma red)</summary>
        ${share.lan.map(linkRow).join('')}
      </details>` : ''}`;
  $$('[data-copy]', card).forEach((b) => b.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); toast('Enlace copiado'); } catch { prompt('Copia este enlace:', b.dataset.copy); }
  }));
}

// Código que el administrador pega en script.google.com (envía los correos desde su Gmail).
function appsScriptCode(key) {
  return `const CLAVE = '${key}';

function doPost(e) {
  const d = JSON.parse(e.postData.contents);
  if (d.clave !== CLAVE) return responder({ ok: false, error: 'clave' });
  MailApp.sendEmail({ to: d.to, subject: d.subject, body: d.subject, htmlBody: d.html, name: d.name || 'Distinto SCZ' });
  return responder({ ok: true });
}

function responder(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function probar() {
  MailApp.sendEmail(Session.getActiveUser().getEmail(), 'Distinto SCZ', 'El script de correos funciona.');
}`;
}

// Configuración del correo de la tienda para avisar a los clientes.
async function renderMailCard(form, modeOverride) {
  const { mail } = await api('/api/admin/mail');
  const mode = modeOverride || mail.mail_mode;
  const code = appsScriptCode(mail.script_key);
  form.innerHTML = `
    <div class="eyebrow" style="margin:0">Avisos por correo</div>
    <h3 style="margin:0">Correos a tus clientes ${mail.enabled ? '<span class="badge approved">Activo</span>' : '<span class="badge">Apagado</span>'}</h3>
    <p class="small muted" style="margin:0">Si el cliente deja su correo, le llega un aviso al hacer el pedido, cuando confirmas el pago y cada vez que cambias el estado.</p>
    <div class="chips">
      <button type="button" class="chip ${mode === 'script' ? 'active' : ''}" data-mode="script">Con Google Apps Script (recomendado)</button>
      <button type="button" class="chip ${mode === 'smtp' ? 'active' : ''}" data-mode="smtp">Con contraseña de aplicación</button>
    </div>
    <input type="hidden" name="mail_mode" value="${mode}">
    ${mode === 'script' ? `
      <ol class="setup-steps small">
        <li>En Chrome, con la sesión de <strong>distintoscz@gmail.com</strong>, abre
          <a href="https://script.google.com/home/projects/create" target="_blank" rel="noopener">script.google.com</a> (se crea un proyecto nuevo).</li>
        <li>Borra todo lo que aparece y pega este código:
          <pre class="code-box" id="scriptCode">${esc(code)}</pre>
          <button type="button" class="btn sm" id="copyCode">Copiar código</button></li>
        <li>Presiona el ícono de <strong>guardar</strong> 💾. Arriba, en la lista de funciones, elige <strong>probar</strong> y presiona <strong>▶ Ejecutar</strong>.
          Google pedirá permiso: <em>Revisar permisos</em> → elige la cuenta → <em>Configuración avanzada</em> → <em>Ir a … (no seguro)</em> → <em>Permitir</em>.
          Es tu propio script, por eso Google lo marca como "no verificado".</li>
        <li>Arriba a la derecha: <strong>Implementar → Nueva implementación</strong>. En el engranaje ⚙ elige <strong>Aplicación web</strong>.
          En <em>Ejecutar como</em>: <strong>Yo</strong>. En <em>Quién tiene acceso</em>: <strong>Cualquier usuario</strong>. Presiona <strong>Implementar</strong>.</li>
        <li>Copia la <strong>URL de la aplicación web</strong> (termina en <code>/exec</code>) y pégala aquí:</li>
      </ol>
      <div class="field"><label for="m-script">URL de la aplicación web</label>
        <input id="m-script" name="script_url" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(mail.script_url)}"></div>
      <div class="field"><label for="m-name">Nombre que verá el cliente</label><input id="m-name" name="smtp_name" value="${esc(mail.smtp_name)}"></div>`
    : `
      <details class="mail-help">
        <summary class="small">Cómo obtener la contraseña de aplicación de Gmail</summary>
        <ol class="small muted">
          <li>Activa la <strong style="color:var(--fg)">Verificación en 2 pasos</strong> en tu cuenta de Google.</li>
          <li>Abre <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noopener" style="text-decoration:underline">myaccount.google.com/apppasswords</a>, escribe <em>Distinto SCZ</em> y presiona <strong style="color:var(--fg)">Crear</strong>.</li>
          <li>Copia la contraseña de 16 letras y pégala aquí. Si Google dice que la opción no está disponible, usa el método con Google Apps Script.</li>
        </ol>
      </details>
      <div class="form-grid">
        <div class="field"><label for="m-user">Gmail de la tienda</label><input id="m-user" name="smtp_user" type="email" placeholder="tienda@gmail.com" value="${esc(mail.smtp_user)}"></div>
        <div class="field"><label for="m-pass">Contraseña de aplicación</label><input id="m-pass" name="smtp_pass" type="password" autocomplete="new-password" placeholder="${mail.has_password ? '•••• guardada (escribe para cambiarla)' : 'xxxx xxxx xxxx xxxx'}"></div>
        <div class="field full"><label for="m-name">Nombre que verá el cliente</label><input id="m-name" name="smtp_name" value="${esc(mail.smtp_name)}"></div>
      </div>
      <details class="mail-help">
        <summary class="small">Opciones avanzadas</summary>
        <div class="form-grid" style="margin-top:0.8rem">
          <div class="field"><label for="m-host">Servidor SMTP</label><input id="m-host" name="smtp_host" value="${esc(mail.smtp_host)}"></div>
          <div class="field"><label for="m-port">Puerto</label><input id="m-port" name="smtp_port" type="number" value="${esc(mail.smtp_port)}"></div>
        </div>
      </details>`}
    <details class="mail-help">
      <summary class="small">Dirección pública de la página (opcional)</summary>
      <div class="field" style="margin-top:0.8rem"><label for="m-site">Para el botón "Ver mi pedido" del correo</label>
        <input id="m-site" name="site_url" placeholder="Si usas COMPARTIR.bat, se usa ese enlace automáticamente" value="${esc(mail.site_url)}"></div>
    </details>
    <div class="btn-row">
      <button class="btn solid" type="submit">Guardar</button>
      ${mail.enabled ? '<button class="btn ghost danger" type="button" id="mailOff">Desactivar</button>' : ''}
    </div>
    <div class="mail-test">
      <input id="m-test" type="email" placeholder="Correo para la prueba" value="${esc(mail.smtp_user || '')}">
      <button class="btn" type="button" id="mailTest" ${mail.enabled ? '' : 'disabled'}>Enviar prueba</button>
    </div>`;
  $$('[data-mode]', form).forEach((b) => b.addEventListener('click', () => renderMailCard(form, b.dataset.mode)));
  $('#copyCode', form)?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(code); toast('Código copiado'); } catch { prompt('Copia este código:', code); }
  });
  form.onsubmit = (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      await api('/api/admin/mail', { method: 'PUT', body: formData(form) });
      toast('Correo guardado');
      renderMailCard(form);
    });
  };
  $('#mailOff', form)?.addEventListener('click', (e) => {
    if (!confirm('¿Desactivar los avisos por correo?')) return;
    withBusy(e.currentTarget, async () => {
      await api('/api/admin/mail', { method: 'PUT', body: { ...formData(form), clear: true } });
      toast('Avisos por correo desactivados');
      renderMailCard(form);
    });
  });
  $('#mailTest', form).addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
    toast('Enviando correo de prueba…');
    await api('/api/admin/mail/test', { method: 'POST', body: { to: $('#m-test', form).value } });
    toast('Correo de prueba enviado. Revisa tu bandeja (y la carpeta de spam).');
  }));
}

async function adminAccount(body) {
  settingsCache = null;
  const settings = await getSettings();
  body.innerHTML = `
    <div class="card share-card" id="shareCard"></div>
    <form class="card form mail-card" id="mailForm"></form>
    <div class="account-grid">
      <form class="card form" id="storeForm">
        <h3>Pagos de la tienda</h3>
        <p class="small muted" style="margin:0">Este QR se muestra a los clientes al realizar su pedido.</p>
        <img class="qr-img small-qr" id="qrPreview" src="${esc(settings.payment_qr)}" alt="QR de pago actual">
        <div class="field"><label for="qrFile">Cambiar QR de pago</label><input type="file" id="qrFile" accept="image/png,image/jpeg,image/webp"></div>
        <div class="field"><label for="waNum">WhatsApp de la tienda (opcional)</label><input id="waNum" name="whatsapp" type="tel" placeholder="Ej: 70012345" value="${esc(settings.whatsapp)}"></div>
        <p class="small muted" style="margin:0">Si lo llenas, los clientes verán un botón para enviarte su comprobante por WhatsApp.</p>
        <button class="btn solid" type="submit">Guardar</button>
      </form>
      <form class="card form" id="passForm">
        <h3>Usuario y contraseña</h3>
        <p class="small muted">Usuario actual: <strong style="color:var(--fg)">${esc(state.user.email)}</strong>.
          Al guardar se cierra tu sesión en <strong style="color:var(--fg)">todos</strong> los dispositivos y vuelves a entrar con los datos nuevos.</p>
        <div class="field"><label for="a-email">Nuevo usuario (correo)</label><input id="a-email" name="email" type="email" autocomplete="username" value="${esc(state.user.email)}"></div>
        <div class="field"><label for="a-new">Nueva contraseña (mínimo 8)</label><input id="a-new" name="next" type="password" minlength="8" autocomplete="new-password" placeholder="Déjala vacía para no cambiarla"></div>
        <div class="field"><label for="a-new2">Repite la nueva contraseña</label><input id="a-new2" name="confirm" type="password" minlength="8" autocomplete="new-password"></div>
        <div class="field"><label for="a-cur">Contraseña actual *</label><input id="a-cur" name="current" type="password" required autocomplete="current-password"></div>
        <button class="btn solid" type="submit">Guardar y cerrar todas las sesiones</button>
        <button class="btn ghost" type="button" id="logoutAll">Solo cerrar sesión en todos los dispositivos</button>
      </form>
    </div>`;
  renderShareCard($('#shareCard'));
  renderMailCard($('#mailForm'));
  let newQr = null;
  $('#qrFile').addEventListener('change', (e) => withBusy(null, async () => {
    const data = await readImageFile(e.target.files[0]);
    const { url } = await api('/api/admin/upload', { method: 'POST', body: { data } });
    newQr = url;
    $('#qrPreview').src = url;
    toast('QR cargado. Presiona Guardar para usarlo.');
  }));
  $('#storeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      const payload = { whatsapp: $('#waNum').value };
      if (newQr) payload.payment_qr = newQr;
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: payload })).settings;
      newQr = null;
      toast('Ajustes guardados');
    });
  });
  const backToLogin = (message) => {
    state.user = null;
    toast(message);
    location.hash = '#/login';
    renderNav();
  };
  $('#passForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!confirm('Se cerrará tu sesión en todos los dispositivos (también en este). ¿Continuar?')) return;
    withBusy(e.submitter, async () => {
      const { email } = await api('/api/me/credentials', { method: 'POST', body: formData(e.target) });
      backToLogin(`Listo. Entra con tu usuario ${email} y la contraseña nueva.`);
    });
  });
  $('#logoutAll').addEventListener('click', (e) => {
    if (!confirm('¿Cerrar tu sesión en todos los dispositivos (también en este)?')) return;
    withBusy(e.currentTarget, async () => {
      await api('/api/me/logout-all', { method: 'POST' });
      backToLogin('Sesión cerrada en todos los dispositivos');
    });
  });
}

/* =================================================================
   Efectos dinámicos
   ================================================================= */
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Las tablas no se animan: con muchas filas son más altas que la pantalla.
const REVEAL_SELECTOR = '.product, .feature, .stat, .order, .section-head, .podium-place, .card, .cta, .empty, .cart-line';

const revealObserver = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('in');
      revealObserver.unobserve(entry.target);
      const val = entry.target.matches('.stat') && $('.val', entry.target);
      if (val) countUp(val);
    }
  }, { threshold: 0, rootMargin: '0px 0px -30px 0px' })
  : null;

function prepareReveal(root) {
  if (!revealObserver || reducedMotion) return;
  const items = root.matches?.(REVEAL_SELECTOR) ? [root] : [];
  items.push(...$$(REVEAL_SELECTOR, root));
  for (const el of items) {
    if (el.classList.contains('reveal') || el.closest('.modal')) continue;
    const siblings = el.parentElement ? [...el.parentElement.children] : [];
    el.style.setProperty('--d', `${Math.min(siblings.indexOf(el), 8) * 70}ms`);
    el.classList.add('reveal');
    revealObserver.observe(el);
  }
}

// Botón de "ojo" para ver u ocultar lo que se escribe en cualquier campo de contraseña.
const EYE_OPEN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_SHUT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M10.6 5.1A10.7 10.7 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.1 6.1C3.6 7.8 2 12 2 12s3.6 7 10 7a10.4 10.4 0 0 0 4.9-1.2"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
function addPasswordToggles(root) {
  const inputs = root.matches?.('input[type="password"]') ? [root] : $$('input[type="password"]', root);
  for (const input of inputs) {
    if (input.dataset.eye) continue;
    input.dataset.eye = '1';
    const wrap = document.createElement('span');
    wrap.className = 'pw-wrap';
    input.replaceWith(wrap);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-eye';
    btn.setAttribute('aria-label', 'Mostrar contraseña');
    btn.innerHTML = EYE_OPEN;
    btn.addEventListener('click', () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.innerHTML = show ? EYE_SHUT : EYE_OPEN;
      btn.setAttribute('aria-label', show ? 'Ocultar contraseña' : 'Mostrar contraseña');
      btn.classList.toggle('on', show);
      input.focus();
    });
    wrap.append(input, btn);
  }
}

new MutationObserver((mutations) => {
  for (const m of mutations) {
    for (const node of m.addedNodes) {
      if (node.nodeType !== 1) continue;
      prepareReveal(node);
      addPasswordToggles(node);
    }
  }
}).observe(document.body, { childList: true, subtree: true });

// Anima los números de las tarjetas de estadísticas desde 0.
function countUp(el) {
  const original = el.textContent.trim();
  const isMoney = original.startsWith(CURRENCY);
  const prefix = isMoney ? CURRENCY : original.startsWith('#') ? '#' : '';
  const raw = original.slice(prefix.length);
  const target = isMoney ? Number(raw.replace(/\./g, '').replace(',', '.')) : Number(raw);
  if (!Number.isFinite(target) || target === 0) return;
  const start = performance.now();
  const duration = 1100;
  const step = (now) => {
    if (!el.isConnected) return;
    const t = Math.min(1, (now - start) / duration);
    const v = target * (1 - Math.pow(1 - t, 3));
    el.textContent = t < 1 ? (isMoney ? money(v) : prefix + Math.round(v)) : original;
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// Barra de progreso de scroll y header compacto.
const scrollBar = $('#scrollProgress');
window.addEventListener('scroll', () => {
  const max = document.documentElement.scrollHeight - window.innerHeight;
  scrollBar.style.transform = `scaleX(${max > 0 ? window.scrollY / max : 0})`;
  $('#topbar').classList.toggle('scrolled', window.scrollY > 40);
}, { passive: true });

/* ---- Pantallas de carga (logo con barra luminosa) ---- */
// Pantalla de carga: devuelve una función para cerrarla (se ve al menos 'min' ms).
// Si hay varias cargas a la vez, la pantalla se cierra cuando termina la última.
let loaderCount = 0;

/* ---- Pantalla de carga navideña: la huella se transforma en una esfera ---- */
// Se decide al instante (antes de que llegue la configuración) con lo último que se supo del tema.
function xmasLoaderOn() {
  if (ADMIN_APP) return false;
  let st = { on: false, end: '2027-01-06T23:59' };
  try { st = { ...st, ...(JSON.parse(localStorage.getItem('xmasLoader2') || '{}')) }; } catch { /* sin almacenamiento */ }
  return st.on !== false && Date.now() < new Date(`${st.end}:00-04:00`).getTime();
}
// Arma (una vez) las capas de la esfera y reinicia la animación cada vez que se muestra la carga.
function armXmasLoader(orb) {
  if (!orb) return;
  if (!xmasLoaderOn()) { orb.classList.remove('xm-morph'); return; }
  if (!orb.querySelector('.xl-swing')) {
    orb.insertAdjacentHTML('beforeend', `
      <svg class="xl-lines" viewBox="0 0 100 100" aria-hidden="true">
        <circle class="xl-ring" cx="50" cy="50" r="48"/>
        <path class="xl-arc a1" d="M50 22a28 28 0 0 1 28 28"/>
        <path class="xl-arc a2" d="M50 78a28 28 0 0 1-28-28"/>
        <path class="xl-arc a3" d="M27 35a28 28 0 0 1 46 0"/>
      </svg>
      <div class="xl-swing" aria-hidden="true">
        <span class="xl-thread"></span>
        <img class="xl-ball" src="/img/loader-sphere.png" alt="">
        <img class="xl-cap" src="/img/loader-cap.png" alt="">
      </div>`);
  }
  orb.classList.remove('xm-morph');
  void orb.offsetWidth; // reinicia la animación
  orb.classList.add('xm-morph');
}

function showLoader(textValue = 'Cargando…', min = 700) {
  const el = $('#loader');
  if (!el || reducedMotion) return async () => {};
  $('#loaderText').textContent = textValue;
  loaderCount++;
  if (el.hidden) armXmasLoader($('.load-orb', el));
  el.hidden = false;
  requestAnimationFrame(() => el.classList.add('show'));
  const started = Date.now();
  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    const wait = Math.max(0, min - (Date.now() - started));
    if (wait) await new Promise((r) => setTimeout(r, wait));
    loaderCount = Math.max(0, loaderCount - 1);
    if (loaderCount) return;
    el.classList.remove('show');
    setTimeout(() => { if (!loaderCount) el.hidden = true; }, 450);
  };
}

// Texto de la pantalla de carga según la página.
function loaderTextFor(route) {
  if (route.startsWith('#/catalogo')) return 'Preparando la colección…';
  if (route.startsWith('#/carrito')) return 'Preparando tu carrito…';
  if (route.startsWith('#/mis-pedidos')) return 'Buscando tus pedidos…';
  if (route.startsWith('#/pedido/')) return 'Cargando tu pedido…';
  if (route.startsWith('#/admin')) return 'Abriendo el panel…';
  if (route.startsWith('#/sorteo')) return 'Preparando el sorteo…';
  return 'Cargando…';
}

// Intro con el logo y la barra de carga: una vez por sesión del navegador.
(function intro() {
  const el = $('#intro');
  let seen = false;
  try { seen = sessionStorage.getItem('introSeen') === '1'; sessionStorage.setItem('introSeen', '1'); } catch { /* sin almacenamiento */ }
  if (seen || reducedMotion) { el.remove(); return; }
  // En temporada, la entrada ya sale con el fondo navideño (se confirma al llegar la configuración).
  if (xmasLoaderOn()) document.body.classList.add('xmas-mode');
  armXmasLoader($('.load-orb', el));
  setTimeout(() => { el.classList.add('done'); setTimeout(() => el.remove(), 900); }, 2600);
})();

/* =================================================================
   Inicio
   ================================================================= */
$('#year').textContent = new Date().getFullYear();

(async function init() {
  // Si se abrió index.html con doble clic, el servidor no está encendido y nada funciona.
  if (location.protocol === 'file:') {
    $('#intro')?.remove();
    app.innerHTML = `
      <div class="form-wrap card center">
        <div class="eyebrow">Falta un paso</div>
        <h2>Así no se abre la página</h2>
        <p class="muted">Abriste el archivo <strong>index.html</strong> directamente, por eso no puedes ingresar.</p>
        <p>Cierra esta pestaña, vuelve a la carpeta principal de la página y dale doble clic a
          <strong>INICIAR.bat</strong> (Windows) o <strong>iniciar.command</strong> (Mac).
          La página se abrirá sola en <strong>http://localhost:3000</strong>.</p>
      </div>`;
    return;
  }
  try {
    const [{ user }] = await Promise.all([api('/api/me'), getSettings()]);
    state.user = user;
  } catch { /* sin sesión */ }
  // El botón flotante usa el número de WhatsApp configurado en Pagos y cuenta.
  if (settingsCache?.whatsapp) $('#waFloat').href = waLink(settingsCache.whatsapp, 'Hola Distinto SCZ, quiero información sobre sus perfumes.');
  if (!ADMIN_APP) { applyBlackFriday(); applyXmas(); applyNy(); }
  router();
})();

/* ---- Cuenta regresiva para el lanzamiento (hora de Bolivia, UTC-4) ---- */
/* ---- Black Friday ---- */
// Activo si el administrador lo encendió y aún no llegó la fecha de fin (hora de Bolivia).
function bfEnd() {
  return new Date(`${settingsCache?.black_friday_end || '2026-11-30T23:59'}:00-04:00`);
}
function bfActive() {
  return settingsCache?.black_friday === '1' && Date.now() < bfEnd();
}
function fmtEnd(d) {
  return d.toLocaleString('es-BO', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'America/La_Paz' });
}
// Barra superior y colores de Black Friday en toda la página.
function applyBlackFriday() {
  const on = bfActive();
  document.body.classList.toggle('bf-mode', on);
  const bar = $('#bfBar');
  if (!bar) return;
  bar.hidden = !on;
  if (!on) return;
  const item = '<span>BLACK DISTINTO</span><span class="dot">✦</span><span>Descuentos en perfumes originales</span><span class="dot">✦</span><span>Paga con QR</span><span class="dot">✦</span><span>Envíos a toda Bolivia</span><span class="dot">✦</span>';
  bar.innerHTML = `<a href="#/catalogo?ofertas" class="bf-bar-track">${item.repeat(4)}</a>`;
}

// Franja Black Friday para las demás páginas (catálogo, carrito, pedidos).
function bfStrip(message) {
  if (!bfActive()) return '';
  return `
    <a class="bf-strip" href="#/catalogo?ofertas">
      <span class="bf-strip-title"><b>BLACK</b> DISTINTO</span>
      <span class="bf-strip-msg">${message}</span>
      <span class="bf-strip-left">Termina en <strong data-bf-left>${bfLeftText()}</strong></span>
    </a>`;
}
function bfLeftText() {
  const sec = Math.max(0, Math.floor((bfEnd() - Date.now()) / 1000));
  const d = Math.floor(sec / 86400);
  const h = Math.floor(sec / 3600) % 24;
  const m = Math.floor(sec / 60) % 60;
  return d ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
}
setInterval(() => {
  $$('[data-bf-left]').forEach((el) => { el.textContent = bfLeftText(); });
  if (document.body.classList.contains('bf-mode') && !bfActive()) applyBlackFriday();
}, 30000);

/* ---- Cuenta regresiva ---- */
let countdownTimer = null;

function countdownHTML(target, title) {
  if (!target || Date.now() >= target) return '';
  const unit = (key, label) => `<div class="cd-unit"><span class="cd-num" data-cd="${key}">00</span><span class="cd-label">${label}</span></div>`;
  return `
    <div class="countdown" id="countdown" data-target="${target.getTime()}">
      <div class="cd-title">${title}</div>
      <div class="cd-units">${unit('d', 'Días')}<span class="cd-sep">:</span>${unit('h', 'Horas')}<span class="cd-sep">:</span>${unit('m', 'Minutos')}<span class="cd-sep">:</span>${unit('s', 'Segundos')}</div>
    </div>`;
}

function startCountdown(doneText = '¡La oferta terminó!', onDone = null) {
  clearInterval(countdownTimer);
  const box = document.getElementById('countdown');
  if (!box) return;
  const target = Number(box.dataset.target);
  const tick = () => {
    if (!document.body.contains(box)) { clearInterval(countdownTimer); return; }
    const left = Math.max(0, target - Date.now());
    if (!left) {
      clearInterval(countdownTimer);
      box.innerHTML = `<div class="cd-title">${doneText}</div>`;
      if (onDone) onDone();
      return;
    }
    const sec = Math.floor(left / 1000);
    const parts = { d: Math.floor(sec / 86400), h: Math.floor(sec / 3600) % 24, m: Math.floor(sec / 60) % 60, s: sec % 60 };
    for (const [k, v] of Object.entries(parts)) {
      const el = box.querySelector(`[data-cd="${k}"]`);
      const txt = String(v).padStart(2, '0');
      if (el.textContent !== txt) { el.textContent = txt; el.classList.remove('tick'); void el.offsetWidth; el.classList.add('tick'); }
    }
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

/* =================================================================
   Sorteo: "Registra tu código"
   ================================================================= */
const raffleDate = () => new Date(`${settingsCache?.raffle_date || '2026-11-30T20:00'}:00-04:00`);
// El sorteo se ve en la tienda solo si está encendido y todavía no pasó su fecha (más unas horas de margen).
const RAFFLE_GRACE_MS = 4 * 3600000;
const raffleOn = () => settingsCache?.raffle_on !== '0' && Date.now() < raffleDate().getTime() + RAFFLE_GRACE_MS;
const rafflePrizesList = () => String(settingsCache?.raffle_prizes || 'Yara Elixir|Asad clásico').split('|').filter(Boolean);
const PLACE = ['1er premio', '2do premio', '3er premio', '4to premio', '5to premio'];

// Códigos que este celular/computadora ya registró (solo para mostrarlos).
const myCodes = {
  read() { try { return JSON.parse(localStorage.getItem('raffle_codes')) || []; } catch { return []; } },
  add(code) { try { localStorage.setItem('raffle_codes', JSON.stringify([...new Set([code, ...this.read()])].slice(0, 30))); } catch { /* sin almacenamiento */ } },
};

function raffleBanner() {
  if (!raffleOn()) return '';
  const prizes = rafflePrizesList();
  return `
    <a class="raffle-banner" href="#/sorteo">
      <span class="rb-gift" aria-hidden="true">🎁</span>
      <span class="rb-text">
        <span class="rb-eyebrow">Gran sorteo · ${raffleDate().toLocaleDateString('es-BO', { day: 'numeric', month: 'long', timeZone: 'America/La_Paz' })}</span>
        <strong>Gana ${prizes.map(esc).join(' o ')}</strong>
        <span class="rb-sub">Cada compra te da un código. Regístralo y participa.</span>
      </span>
      <span class="btn solid sm">Registra tu código</span>
    </a>`;
}

async function viewRaffle() {
  // Sorteo terminado o apagado: la página del sorteo ya no existe para los clientes.
  if (!raffleOn()) { location.replace('#/'); return; }
  const data = await api('/api/raffle');
  const prizes = data.prizes;
  const date = new Date(`${data.date}:00-04:00`);
  const drawn = data.winners.length > 0;
  const mine = myCodes.read();
  app.innerHTML = `
    <section class="raffle">
      <div class="raffle-head">
        <div class="eyebrow">Gran sorteo Distinto SCZ</div>
        <h1 class="raffle-title">Registra tu código</h1>
        <p class="raffle-lead">Por cada compra te damos un <strong>código</strong>. Regístralo aquí y participa por estos premios. <span class="muted">Más compras, más códigos, más oportunidades.</span></p>
      </div>
      ${drawn ? `
        <div class="card raffle-winners">
          <div class="eyebrow" style="margin:0">Resultados</div>
          <h2 style="margin:0.3rem 0 1rem">¡Felicidades a los ganadores!</h2>
          <div class="prize-grid">
            ${data.winners.map((w) => `
              <div class="prize-card won">
                <div class="prize-place">${esc(PLACE[w.rank - 1] || `Premio ${w.rank}`)}</div>
                <div class="prize-name">${esc(w.prize)}</div>
                <div class="prize-winner">${esc(w.name)} <span class="muted">· ${esc(w.phone)}</span></div>
                <div class="prize-code">${esc(w.code)}</div>
              </div>`).join('')}
          </div>
          <p class="small muted" style="margin:1rem 0 0">Nos comunicaremos con los ganadores por WhatsApp.</p>
        </div>` : `
        <div class="prize-grid">
          ${prizes.map((p, i) => `
            <div class="prize-card">
              <div class="prize-shine" aria-hidden="true"></div>
              <div class="prize-place">${esc(PLACE[i] || `Premio ${i + 1}`)}</div>
              <img class="prize-emblem" src="/img/emblem.png" alt="" aria-hidden="true">
              <div class="prize-name">${esc(p)}</div>
            </div>`).join('')}
        </div>
        ${countdownHTML(date, `Sorteo: ${fmtEnd(date)}`)}`}
      ${data.on && !drawn ? `
        <form class="card form raffle-form" id="raffleForm">
          <h3 style="margin:0">Ingresa tus datos</h3>
          <div class="field"><label for="rf-code">Tu código *</label>
            <input id="rf-code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="DS-XXXX-XXXX" maxlength="14" class="code-input"></div>
          <div class="field"><label for="rf-name">Nombre completo *</label><input id="rf-name" name="name" required maxlength="120" autocomplete="name"></div>
          <div class="form-grid">
            <div class="field"><label for="rf-phone">Celular / WhatsApp *</label><input id="rf-phone" name="phone" type="tel" required autocomplete="tel" placeholder="Ej: 70012345"></div>
            <div class="field"><label for="rf-ci">CI (opcional)</label><input id="rf-ci" name="ci" maxlength="30" inputmode="numeric"></div>
          </div>
          <button class="btn solid" type="submit">Registrar mi código</button>
          <p class="small muted" style="margin:0">Usaremos tu celular solo para avisarte si ganas. Cada código se puede registrar una sola vez.</p>
        </form>` : ''}
      ${mine.length ? `
        <div class="card raffle-mine">
          <div class="eyebrow" style="margin:0">Registrados en este dispositivo</div>
          <div class="my-codes">${mine.map((c) => `<span class="code-chip">${esc(c)}</span>`).join('')}</div>
        </div>` : ''}
    </section>`;
  if (!drawn) startCountdown('¡Hoy es el sorteo!');
  const form = $('#raffleForm');
  if (!form) return;
  // El código se escribe en mayúsculas con el formato DS-XXXX-XXXX.
  const codeInput = $('#rf-code');
  codeInput.addEventListener('input', () => {
    const raw = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^DS/, '').slice(0, 8);
    codeInput.value = raw ? `DS-${raw.slice(0, 4)}${raw.length > 4 ? `-${raw.slice(4)}` : ''}` : '';
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      const { code, chances } = await api('/api/raffle/register', { method: 'POST', body: formData(form) });
      myCodes.add(code);
      openModal(`
        <div class="op-result ok">
          <div class="paid-check">✓</div>
          <h3>¡Ya estás participando!</h3>
          <div class="code-chip big">${esc(code)}</div>
          <p class="muted">${chances > 1 ? `Tienes <strong style="color:var(--fg)">${chances} códigos</strong> registrados: ${chances} oportunidades de ganar.` : 'Guarda tu código. Más compras, más oportunidades.'}</p>
          <p class="small muted">Sorteo: ${esc(fmtEnd(date))}</p>
          <button class="btn solid" type="button" id="rfOk">Listo</button>
        </div>`);
      $('#rfOk').addEventListener('click', () => { closeModal(); viewRaffle(); });
    });
  });
}

/* ---- Panel: pestaña Sorteo ---- */
async function adminRaffle(body) {
  const { codes, prizes, settings } = await api('/api/admin/raffle');
  const registered = codes.filter((c) => c.registered_at);
  const winners = codes.filter((c) => c.winner_rank).sort((a, b) => a.winner_rank - b.winner_rank);
  const people = new Set(registered.map((c) => String(c.phone).replace(/\D/g, ''))).size;
  body.innerHTML = `
    <div class="stats">
      <div class="stat"><div class="lbl">Códigos generados</div><div class="val">${codes.length}</div></div>
      <div class="stat"><div class="lbl">Códigos registrados</div><div class="val">${registered.length}</div></div>
      <div class="stat"><div class="lbl">Personas participando</div><div class="val">${people}</div></div>
      <div class="stat"><div class="lbl">Sin registrar</div><div class="val">${codes.length - registered.length}</div></div>
    </div>

    <div class="raffle-admin-grid">
      <form class="card form" id="genForm">
        <div class="eyebrow" style="margin:0">Generar códigos</div>
        <h3 style="margin:0">Un código por cada compra</h3>
        <div class="form-grid">
          <div class="field"><label for="g-count">Cantidad</label><input id="g-count" name="count" type="number" min="1" max="200" value="1"></div>
          <div class="field"><label for="g-note">Nota (opcional)</label><input id="g-note" name="note" maxlength="160" placeholder="Ej: Ana, compra en tienda"></div>
        </div>
        <button class="btn solid" type="submit">Generar</button>
        <p class="small muted" style="margin:0">También puedes generar el cupón desde cada pedido (botón 🎟 Cupón en Pedidos).</p>
      </form>

      <form class="card form" id="raffleSettings">
        <div class="eyebrow" style="margin:0">Configuración</div>
        <h3 style="margin:0">Sorteo ${settings.raffle_on === '1' ? '<span class="badge approved">Activo</span>' : '<span class="badge">Apagado</span>'}</h3>
        <label class="checkbox"><input type="checkbox" name="raffle_on" ${settings.raffle_on === '1' ? 'checked' : ''}> Mostrar "Registra tu código" en la página</label>
        <div class="field"><label for="r-date">Fecha y hora del sorteo</label><input type="datetime-local" id="r-date" name="raffle_date" value="${esc(settings.raffle_date)}"></div>
        <div class="field"><label for="r-prizes">Premios (uno por línea, en orden)</label><textarea id="r-prizes" name="raffle_prizes" rows="3">${esc(prizes.join('\n'))}</textarea></div>
        <button class="btn" type="submit">Guardar</button>
      </form>
    </div>

    <div class="card raffle-draw">
      <div>
        <div class="eyebrow" style="margin:0">Sorteo</div>
        <h3 style="margin:0.3rem 0">${winners.length ? '🏆 Ganadores' : `Sortear ${prizes.length} ganador${prizes.length === 1 ? '' : 'es'}`}</h3>
        ${winners.length ? `
          <ul class="order-items">${winners.map((w) => `<li><span><strong>${esc(w.prize)}</strong> → ${esc(w.name)} · ${esc(w.phone)}${w.ci ? ` · CI ${esc(w.ci)}` : ''} · <span class="code-chip">${esc(w.code)}</span></span>
            ${w.phone ? `<a class="btn sm ok" target="_blank" rel="noopener" href="${esc(waLink(w.phone, `¡Hola ${w.name.split(' ')[0]}! Te escribimos de Distinto SCZ: ganaste ${w.prize} en nuestro sorteo con el código ${w.code}. 🎉`))}">WhatsApp</a>` : ''}</li>`).join('')}</ul>`
          : `<p class="small muted" style="margin:0">Elige al azar un ganador por premio entre los códigos registrados. Cada código es una oportunidad y una persona no puede ganar dos premios.</p>`}
      </div>
      <div class="raffle-actions">
      ${winners.length
        ? `<button class="btn" type="button" id="replayDraw">▶ Ver presentación de ganadores</button>
           <button class="btn ghost danger" type="button" id="resetDraw">Anular resultado</button>`
        : `<button class="btn" type="button" id="testDraw" ${people < prizes.length ? 'disabled' : ''}>▶ Probar sorteo (no guarda nada)</button>
           <button class="btn solid bf-cta" type="button" id="doDraw" ${people < prizes.length ? 'disabled' : ''}>🎲 Sortear ganadores</button>
           ${people < prizes.length ? `<p class="small muted" style="margin:0">Se necesitan al menos ${prizes.length} personas con código registrado (hay ${people}).</p>` : ''}`}
      </div>
    </div>

    <div class="section-head" style="margin-top:1.5rem"><h2>Códigos</h2>
      <div class="chips">
        <button type="button" class="chip active" data-cf="">Todos</button>
        <button type="button" class="chip" data-cf="reg">Registrados</button>
        <button type="button" class="chip" data-cf="free">Sin registrar</button>
      </div>
    </div>
    <input type="search" id="codeSearch" placeholder="Buscar código, nombre o celular…" style="max-width:360px;margin-bottom:1rem">
    <div id="codeList"></div>`;

  let filter = '';
  const draw = () => {
    const q = $('#codeSearch', body).value.trim().toLowerCase();
    const list = codes.filter((c) => (!filter || (filter === 'reg' ? c.registered_at : !c.registered_at))
      && (!q || `${c.code} ${c.name || ''} ${c.phone || ''} ${c.note || ''}`.toLowerCase().includes(q)));
    $('#codeList', body).innerHTML = list.length ? `
      <div class="table-wrap"><table class="stack">
        <thead><tr><th>Código</th><th>Estado</th><th>Registrado por</th><th>Nota / pedido</th><th class="num">Acciones</th></tr></thead>
        <tbody>${list.map((c) => `
          <tr>
            <td class="cell-title"><span class="code-chip">${esc(c.code)}</span>${c.winner_rank ? ` <span class="badge approved">🏆 ${esc(c.prize)}</span>` : ''}<div class="small muted">Creado ${fmtDay(c.created_local.slice(0, 10))}</div></td>
            <td data-label="Estado">${c.registered_at ? '<span class="badge approved">Registrado</span>' : '<span class="badge">Sin registrar</span>'}</td>
            <td data-label="Registrado por">${c.registered_at ? `${esc(c.name)}<div class="small muted">${esc(c.phone)}${c.ci ? ` · CI ${esc(c.ci)}` : ''} · ${fmtDay(c.registered_local.slice(0, 10))}</div>` : '<span class="muted">—</span>'}</td>
            <td data-label="Nota / pedido" class="small">${[c.note, c.order_id ? `Pedido #${c.order_id}${c.order_client ? ` · ${c.order_client}` : ''}` : ''].filter(Boolean).map(esc).join('<br>') || '<span class="muted">—</span>'}</td>
            <td class="num cell-actions"><div class="btn-row" style="justify-content:flex-end">
              <button class="btn sm" type="button" data-copy="${esc(c.code)}">Copiar</button>
              <button class="btn sm ghost danger" type="button" data-del-code="${c.id}" data-reg="${c.registered_at ? 1 : ''}">×</button>
            </div></td>
          </tr>`).join('')}</tbody>
      </table></div>` : '<div class="empty">No hay códigos con ese filtro.</div>';
    $$('[data-copy]', body).forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy)));
    $$('[data-del-code]', body).forEach((b) => b.addEventListener('click', () => {
      const run = async (password) => {
        await api(`/api/admin/raffle/codes/${b.dataset.delCode}`, { method: 'DELETE', body: { password } });
        toast('Código borrado');
        adminRaffle(body);
      };
      if (b.dataset.reg) confirmWithPassword({ title: 'Borrar un código ya registrado', message: 'Esa persona dejará de participar con este código.', button: 'Borrar', action: run });
      else if (confirm('¿Borrar este código?')) withBusy(b, () => run());
    }));
  };
  $('#codeSearch', body).addEventListener('input', draw);
  $$('[data-cf]', body).forEach((chip) => chip.addEventListener('click', () => {
    filter = chip.dataset.cf;
    $$('[data-cf]', body).forEach((c) => c.classList.toggle('active', c === chip));
    draw();
  }));
  draw();

  $('#genForm', body).addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy(e.submitter, async () => {
      const { codes: made } = await api('/api/admin/raffle/codes', { method: 'POST', body: formData(e.target) });
      showCodes(made);
      adminRaffle(body);
    });
  });
  $('#raffleSettings', body).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    withBusy(e.submitter, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: {
        raffle_on: f.raffle_on.checked, raffle_date: f.raffle_date.value, raffle_prizes: f.raffle_prizes.value.split('\n'),
      } })).settings;
      toast('Sorteo guardado');
      renderNav();
      adminRaffle(body);
    });
  });
  $('#doDraw', body)?.addEventListener('click', () => confirmWithPassword({
    title: 'Sortear ganadores',
    message: `Se elegirá al azar 1 ganador por premio (${prizes.join(', ')}) entre ${registered.length} códigos registrados. El resultado se publica en la página.`,
    button: 'Sortear',
    action: async (password) => {
      const result = await api('/api/admin/raffle/draw', { method: 'POST', body: { password } });
      closeModal();
      // El resultado ya quedó guardado: la presentación solo lo muestra con la cuenta regresiva.
      raffleShow(result, { onClose: () => adminRaffle(body) });
    },
  }));
  $('#testDraw', body)?.addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
    raffleShow(await api('/api/admin/raffle/test', { method: 'POST' }), { test: true });
  }));
  $('#replayDraw', body)?.addEventListener('click', () => {
    const pool = registered.map((c) => c.code);
    const saved = winners.map((w) => ({ rank: w.winner_rank, prize: w.prize, code: w.code, name: w.name, phone: w.phone }));
    raffleShow({ winners: saved, codes: registered.length, people, pool }, { replay: true });
  });
  $('#resetDraw', body)?.addEventListener('click', () => confirmWithPassword({
    title: 'Anular el resultado del sorteo',
    message: 'Los ganadores dejan de mostrarse y podrás volver a sortear.',
    button: 'Anular',
    action: async (password) => {
      await api('/api/admin/raffle/reset', { method: 'POST', body: { password } });
      toast('Resultado anulado');
      adminRaffle(body);
    },
  }));
}

function copyText(textValue) {
  (navigator.clipboard?.writeText(textValue) || Promise.reject()).then(() => toast(`Copiado: ${textValue}`)).catch(() => prompt('Copia el código:', textValue));
}

// Ventana con los códigos recién generados (para copiarlos o enviarlos por WhatsApp).
function showCodes(codesList, phone = '', clientName = '') {
  const msg = (code) => `¡Gracias por tu compra en Distinto SCZ! 🎁 Tu código para el sorteo es ${code}. Regístralo en ${location.origin}/#/sorteo y participa.`;
  openModal(`
    <div class="op-result ok">
      <div class="paid-check">🎟</div>
      <h3>${codesList.length === 1 ? 'Código generado' : `${codesList.length} códigos generados`}</h3>
      <div class="my-codes">${codesList.map((c) => `<span class="code-chip big">${esc(c)}</span>`).join('')}</div>
      <div class="btn-row" style="justify-content:center">
        <button class="btn" type="button" id="copyCodes">Copiar ${codesList.length === 1 ? 'código' : 'todos'}</button>
        ${codesList.length === 1 ? `<a class="btn ok" target="_blank" rel="noopener" href="${esc(phone ? waLink(phone, msg(codesList[0])) : `https://wa.me/?text=${encodeURIComponent(msg(codesList[0]))}`)}">Enviar por WhatsApp${clientName ? ` a ${esc(clientName.split(' ')[0])}` : ''}</a>` : ''}
      </div>
      <button class="btn solid" type="button" id="codesOk">Listo</button>
    </div>`);
  $('#copyCodes').addEventListener('click', () => copyText(codesList.join('\n')));
  $('#codesOk').addEventListener('click', closeModal);
}

/* =================================================================
   Contador de visitas (propio, sin servicios externos)
   ================================================================= */
const visitInfo = (() => {
  const rid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
  let visitor = null;
  let isNew = false;
  let session = null;
  try {
    visitor = localStorage.getItem('ds_vid');
    if (!visitor) { visitor = rid(); isNew = true; localStorage.setItem('ds_vid', visitor); }
    session = sessionStorage.getItem('ds_sid');
    if (!session) { session = rid(); sessionStorage.setItem('ds_sid', session); }
  } catch {
    visitor = visitor || rid();
    session = session || rid();
  }
  // Etiqueta del link (?ref=instagram) y página de la que vino: solo importan en la primera página de la sesión.
  const ref = new URLSearchParams(location.search).get('ref') || new URLSearchParams(location.search).get('utm_source') || '';
  return { visitor, session, isNew, ref, referrer: document.referrer };
})();
let firstTrack = true;

function track(kind = 'view') {
  if (ADMIN_APP || state.user?.role === 'admin' || location.protocol === 'file:') return; // el administrador no se cuenta
  const body = JSON.stringify({
    kind, path: location.hash || '#/', visitor: visitInfo.visitor, session: visitInfo.session,
    new: visitInfo.isNew && firstTrack, ref: visitInfo.ref, referrer: visitInfo.referrer,
  });
  firstTrack = false;
  try {
    if (navigator.sendBeacon?.('/api/track', new Blob([body], { type: 'application/json' }))) return;
  } catch { /* se usa fetch */ }
  fetch('/api/track', { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true, credentials: 'same-origin' }).catch(() => {});
}

/* ---- Panel: pestaña Visitas ---- */
const PAGE_LABELS = { '#/': 'Inicio', '#/catalogo': 'Catálogo', '#/carrito': 'Carrito', '#/mis-pedidos': 'Mis pedidos', '#/pedido': 'Seguimiento de pedido', '#/sorteo': 'Sorteo', '#/login': 'Acceso' };
const SOURCE_ICONS = { Instagram: '📸', Facebook: '📘', TikTok: '🎵', WhatsApp: '💬', 'Estados de WhatsApp': '💬', Google: '🔎', 'Código QR': '🔳', Directo: '🔗' };

async function adminVisits(body, _s, range = { key: 'today' }) {
  const today = new Date();
  const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const ranges = {
    today: () => [iso(today), iso(today)],
    yesterday: () => { const d = new Date(today); d.setDate(d.getDate() - 1); return [iso(d), iso(d)]; },
    week: () => { const d = new Date(today); d.setDate(d.getDate() - 6); return [iso(d), iso(today)]; },
    month: () => [iso(new Date(today.getFullYear(), today.getMonth(), 1)), iso(today)],
    d30: () => { const d = new Date(today); d.setDate(d.getDate() - 29); return [iso(d), iso(today)]; },
  };
  const [from, to] = range.key === 'custom' ? [range.from, range.to] : ranges[range.key]();
  const a = await api(`/api/admin/analytics?from=${from}&to=${to}`);
  const t = a.totals;
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—');
  const bar = (n, max) => `<span class="an-bar"><i style="width:${max ? Math.max(3, (n / max) * 100) : 0}%"></i></span>`;
  const maxDay = Math.max(1, ...a.byDay.map((d) => d.visitors));
  const maxSrc = Math.max(1, ...a.sources.map((x) => x.visitors));
  const maxPage = Math.max(1, ...a.pages.map((x) => x.visitors));
  const maxHour = Math.max(1, ...a.hours.map((x) => x.visitors));
  const hourMap = Object.fromEntries(a.hours.map((h) => [h.h, h.visitors]));
  const site = location.origin;

  body.innerHTML = `
    <div class="an-head">
      <div class="chips">
        ${[['today', 'Hoy'], ['yesterday', 'Ayer'], ['week', '7 días'], ['month', 'Este mes'], ['d30', '30 días']]
          .map(([k, l]) => `<button type="button" class="chip ${range.key === k ? 'active' : ''}" data-range="${k}">${l}</button>`).join('')}
      </div>
      <form class="an-custom" id="anCustom">
        <input type="date" name="from" value="${from}" aria-label="Desde"><span class="muted">a</span><input type="date" name="to" value="${to}" aria-label="Hasta">
        <button class="btn sm" type="submit">Ver</button>
      </form>
      <div class="an-live"><span class="live-dot"></span> <strong>${t.live}</strong> ${t.live === 1 ? 'persona' : 'personas'} en la página ahora</div>
    </div>

    <div class="stats">
      <div class="stat"><div class="lbl">Personas que entraron</div><div class="val">${t.visitors}</div></div>
      <div class="stat"><div class="lbl">Nuevas</div><div class="val">${t.newVisitors}</div></div>
      <div class="stat"><div class="lbl">Visitas</div><div class="val">${t.sessions}</div></div>
      <div class="stat"><div class="lbl">Páginas vistas</div><div class="val">${t.views}</div></div>
    </div>

    <div class="card an-funnel">
      <div class="eyebrow" style="margin:0">¿Compran los que entran?</div>
      <div class="funnel">
        <div class="f-step"><strong>${t.visitors}</strong><span>entraron</span></div>
        <div class="f-arrow">→</div>
        <div class="f-step"><strong>${t.catalogVisitors}</strong><span>vieron el catálogo</span><em>${pct(t.catalogVisitors, t.visitors)}</em></div>
        <div class="f-arrow">→</div>
        <div class="f-step"><strong>${t.cartVisitors}</strong><span>agregaron al carrito</span><em>${pct(t.cartVisitors, t.visitors)}</em></div>
        <div class="f-arrow">→</div>
        <div class="f-step hl"><strong>${t.orders}</strong><span>hicieron pedido</span><em>${pct(t.orders, t.visitors)}</em></div>
      </div>
    </div>

    <div class="an-grid">
      <div class="card">
        <h3 style="margin-top:0">De dónde vienen</h3>
        ${a.sources.length ? `<ul class="an-list">${a.sources.map((x) => `<li><span>${SOURCE_ICONS[x.source] || '🌐'} ${esc(x.source === 'Directo' ? 'Directo (link copiado, WhatsApp, escrito a mano)' : x.source)}</span>${bar(x.visitors, maxSrc)}<strong>${x.visitors}</strong></li>`).join('')}</ul>` : '<p class="muted small">Todavía no hay visitas en estas fechas.</p>'}
      </div>
      <div class="card">
        <h3 style="margin-top:0">Qué miran</h3>
        ${a.pages.length ? `<ul class="an-list">${a.pages.map((x) => `<li><span>${esc(PAGE_LABELS[x.path] || x.path)}</span>${bar(x.visitors, maxPage)}<strong>${x.visitors}</strong></li>`).join('')}</ul>` : '<p class="muted small">Sin datos.</p>'}
        ${a.devices.length ? `<div class="an-devices">${a.devices.map((d) => `<span>${d.device === 'Celular' ? '📱' : d.device === 'Tablet' ? '📲' : '💻'} ${esc(d.device)} <strong>${pct(d.visitors, t.visitors)}</strong></span>`).join('')}</div>` : ''}
      </div>
    </div>

    ${a.byDay.length > 1 ? `
      <div class="card">
        <h3 style="margin-top:0">Personas por día</h3>
        <div class="an-days">${a.byDay.map((d) => `<div class="an-day" title="${fmtDay(d.day)}: ${d.visitors} personas"><span class="an-day-n">${d.visitors}</span><i style="height:${(d.visitors / maxDay) * 100}%"></i><span class="an-day-l">${d.day.slice(8)}/${d.day.slice(5, 7)}</span></div>`).join('')}</div>
      </div>` : ''}

    <div class="card">
      <h3 style="margin-top:0">A qué hora entran</h3>
      <div class="an-hours">${Array.from({ length: 24 }, (_, h) => `<div class="an-hour" title="${h}:00 · ${hourMap[h] || 0} personas"><i style="height:${((hourMap[h] || 0) / maxHour) * 100}%"></i><span>${h % 3 === 0 ? h : ''}</span></div>`).join('')}</div>
    </div>

    <div class="card an-links">
      <div class="eyebrow" style="margin:0">Links con etiqueta</div>
      <h3 style="margin:0.3rem 0">Usa un link distinto en cada lugar donde compartes</h3>
      <p class="small muted" style="margin:0 0 0.8rem">Así sabrás exactamente cuántas personas vienen de tu Instagram, de tus estados de WhatsApp, de TikTok, etc.</p>
      <div class="an-link-form">
        <select id="lkSource">
          <option value="instagram">Instagram (bio o historias)</option>
          <option value="estados">Estados de WhatsApp</option>
          <option value="whatsapp">Mensajes de WhatsApp</option>
          <option value="tiktok">TikTok</option>
          <option value="facebook">Facebook</option>
          <option value="qr">Código QR impreso</option>
          <option value="otro">Otro (escribe el nombre)</option>
        </select>
        <input id="lkOther" placeholder="Ej: grupo-ventas" maxlength="30" hidden>
        <select id="lkPage">
          <option value="#/">Inicio</option>
          <option value="#/catalogo">Catálogo</option>
          <option value="#/catalogo?ofertas">Ofertas</option>
          <option value="#/sorteo">Sorteo</option>
        </select>
      </div>
      <div class="an-link-out"><code id="lkUrl"></code><button class="btn sm solid" type="button" id="lkCopy">Copiar link</button></div>
    </div>`;

  $$('[data-range]', body).forEach((c) => c.addEventListener('click', () => withBusy(null, () => adminVisits(body, null, { key: c.dataset.range }))));
  $('#anCustom', body).addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (!f.from.value || !f.to.value || f.from.value > f.to.value) { toast('Revisa las fechas', true); return; }
    withBusy(e.submitter, () => adminVisits(body, null, { key: 'custom', from: f.from.value, to: f.to.value }));
  });
  const makeLink = () => {
    const src = $('#lkSource', body).value;
    $('#lkOther', body).hidden = src !== 'otro';
    const tag = src === 'otro' ? ($('#lkOther', body).value.toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'otro') : src;
    $('#lkUrl', body).textContent = `${site}/?ref=${tag}${$('#lkPage', body).value}`;
  };
  ['#lkSource', '#lkPage'].forEach((s) => $(s, body).addEventListener('change', makeLink));
  $('#lkOther', body).addEventListener('input', makeLink);
  $('#lkCopy', body).addEventListener('click', () => copyText($('#lkUrl', body).textContent));
  makeLink();
}

/* =================================================================
   Combos: varios perfumes (sellados o decants) por un precio especial
   ================================================================= */
// Clave del carrito de un combo: "combo:3:12-0.14-5" (combo 3 con el perfume 12 sellado y el 14 en decant de 5 ml).
const isComboKey = (key) => String(key).startsWith('combo:');
function comboKey(id, choices) {
  const sig = choices.map((c) => `${c.perfume_id}-${c.ml || 0}`).sort().join('.');
  return `combo:${id}:${sig}`;
}
function parseComboKey(key) {
  const [, id, sig = ''] = String(key).split(':');
  return {
    id: Number(id),
    choices: sig.split('.').filter(Boolean).map((x) => { const [pid, ml] = x.split('-'); return { perfume_id: Number(pid), ml: Number(ml) || null }; }),
  };
}
const combosById = {};
function rememberCombos(combos = []) { combos.forEach((c) => { combosById[c.id] = c; }); }
const optionLabel = (o) => `${o.name}${o.ml ? ` · Decant ${fmtMl(o.ml)} ml` : o.size_ml ? ` ${o.size_ml} ml` : ''}`;
const sameOption = (a, b) => Number(a.perfume_id) === Number(b.perfume_id) && (a.ml || null) === (b.ml || null);

function comboVisual(c) {
  if (c.image) return `<img src="${esc(c.image)}" alt="${esc(c.name)}" loading="lazy">`;
  const pics = c.options.filter((o) => o.image).slice(0, 4);
  if (!pics.length) return '<img class="placeholder-emblem" src="/img/emblem.png" alt="">';
  return `<div class="combo-mosaic n${pics.length}">${pics.map((o) => `<img src="${esc(o.image)}" alt="" loading="lazy">`).join('')}</div>`;
}

function comboCard(c) {
  const shown = c.options.slice(0, 8);
  const more = c.options.length - shown.length;
  return `
    <article class="combo-card ${c.available ? '' : 'sold-out'}" data-combo="${c.id}">
      <div class="combo-visual">${comboVisual(c)}<span class="combo-badge">Combo</span>${c.available ? '' : '<span class="stock-badge out">Agotado</span>'}</div>
      <div class="combo-body">
        <div class="combo-kind">${c.fixed ? `Incluye ${c.pick} perfumes` : `${c.pick} a elección`}</div>
        <h3 class="combo-name">${esc(c.name)}</h3>
        ${c.description ? `<p class="combo-desc">${esc(c.description)}</p>` : ''}
        <ul class="combo-opts">${shown.map((o) => `<li class="${o.available ? '' : 'off'}"><span>${esc(o.brand || '')}</span> ${esc(optionLabel(o))}</li>`).join('')}${more > 0 ? `<li class="muted">y ${more} más</li>` : ''}</ul>
        <div class="combo-foot">
          <div class="product-price ${c.regular ? 'has-deal' : ''}">${c.regular ? `<s class="old-price">${money(c.regular)}</s><span class="deal-price">${money(c.price)}</span>` : money(c.price)}</div>
          ${c.available
            ? `<button type="button" class="btn sm solid" data-combo-add="${c.id}">${c.fixed ? 'Al carrito' : `Elegir mis ${c.pick}`}</button>`
            : '<button class="btn sm" disabled>Agotado</button>'}
        </div>
      </div>
    </article>`;
}

function combosSection(combos, { eyebrow = 'Combos', title = 'Combos especiales', id = 'combos' } = {}) {
  if (!combos?.length) return '';
  return `
    <section class="section combos-section" id="${id}">
      <div class="section-head"><div><div class="eyebrow ${bfActive() ? 'bf-eyebrow' : ''}">${eyebrow}</div><h2>${title}</h2></div></div>
      <div class="combo-grid">${combos.map(comboCard).join('')}</div>
    </section>`;
}

function addComboToCart(c, choices) {
  cart.add(comboKey(c.id, choices), 1);
  track('cart');
  const icon = $('[data-cart-icon]');
  if (icon) { icon.classList.remove('bump'); void icon.offsetWidth; icon.classList.add('bump'); }
  toast(`Combo ${c.name} agregado al carrito`);
}

// Ventana para que el cliente elija los perfumes de su combo.
function comboPicker(c) {
  const counts = c.options.map(() => 0);
  const cap = c.allow_repeat ? c.pick : 1;
  const root = openModal(`
    <div class="eyebrow">Arma tu combo</div>
    <h3>${esc(c.name)}</h3>
    <p class="muted small" style="margin-top:0">Elige ${c.pick} ${c.pick === 1 ? 'perfume' : 'perfumes'}${c.allow_repeat ? ' (puedes repetir)' : ''} · total ${money(c.price)}</p>
    <div class="pick-list">
      ${c.options.map((o, i) => `
        <div class="pick-row ${o.available ? '' : 'off'}" data-i="${i}">
          <div class="pick-img">${o.image ? `<img src="${esc(o.image)}" alt="">` : ''}</div>
          <div class="pick-info"><div class="product-brand">${esc(o.brand || '')}</div><div class="pick-name">${esc(optionLabel(o))}</div></div>
          ${o.available ? `<div class="qty"><button type="button" data-pick="-1" aria-label="Quitar">−</button><input type="number" value="0" readonly aria-label="Cantidad"><button type="button" data-pick="1" aria-label="Agregar">+</button></div>`
            : '<span class="small muted">Agotado</span>'}
        </div>`).join('')}
    </div>
    <div class="pick-foot">
      <span id="pickCount" class="muted"></span>
      <button class="btn solid" id="pickAdd" disabled>Agregar al carrito</button>
    </div>`);
  const total = () => counts.reduce((a, b) => a + b, 0);
  const sync = () => {
    $$('.pick-row', root).forEach((row) => {
      const input = $('input', row);
      if (input) input.value = counts[row.dataset.i];
      row.classList.toggle('picked', counts[row.dataset.i] > 0);
    });
    const n = total();
    $('#pickCount', root).textContent = n === c.pick ? '¡Listo!' : `Elegiste ${n} de ${c.pick}`;
    $('#pickAdd', root).disabled = n !== c.pick;
  };
  $$('[data-pick]', root).forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.closest('.pick-row').dataset.i);
    const step = Number(b.dataset.pick);
    if (step > 0 && (total() >= c.pick || counts[i] >= cap)) {
      if (total() >= c.pick) toast(`Ya elegiste ${c.pick}. Quita uno para cambiarlo.`);
      return;
    }
    counts[i] = Math.max(0, counts[i] + step);
    sync();
  }));
  $('#pickAdd', root).addEventListener('click', () => {
    const choices = c.options.flatMap((o, i) => Array(counts[i]).fill({ perfume_id: o.perfume_id, ml: o.ml }));
    addComboToCart(c, choices);
    closeModal();
  });
  sync();
}

app.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-combo-add]');
  if (!btn) return;
  const c = combosById[btn.dataset.comboAdd];
  if (!c) return;
  if (c.fixed) addComboToCart(c, c.options.map((o) => ({ perfume_id: o.perfume_id, ml: o.ml })));
  else comboPicker(c);
});

// Línea del carrito de un combo (null si el combo o lo elegido ya no está disponible).
function comboCartLine(key, qty, combos) {
  const { id, choices } = parseComboKey(key);
  const c = combos.find((x) => x.id === id);
  if (!c || !c.available || choices.length !== c.pick) return null;
  const opts = choices.map((ch) => c.options.find((o) => sameOption(o, ch)));
  if (opts.some((o) => !o || !o.available)) return null;
  return { key, combo: c, qty, unit: c.price, choices, opts, savings: c.regular ? (c.regular - c.price) * qty : 0 };
}

/* ---- Panel: pestaña Combos ---- */
async function adminCombos(body) {
  const [{ combos }, { perfumes }] = await Promise.all([api('/api/admin/combos'), api('/api/admin/perfumes')]);
  body.innerHTML = `
    <div class="section-head" style="margin-top:0">
      <div><h2 style="margin:0">Combos</h2><div class="small muted">Varios perfumes (sellados o decants) por un precio especial. Se muestran en el inicio y en el catálogo.</div></div>
      <button class="btn solid" id="newCombo">+ Crear combo</button>
    </div>
    ${combos.length ? `<div class="combo-admin-list">${combos.map((c) => `
      <div class="card combo-admin ${c.active ? '' : 'is-off'}">
        <div class="combo-admin-head">
          <div>
            <div class="eyebrow" style="margin:0">${c.fixed ? `Combo fijo · ${c.pick} perfumes` : `${c.pick} a elección${c.allow_repeat ? ' · se puede repetir' : ''}`}</div>
            <h3 style="margin:0.2rem 0">${esc(c.name)}</h3>
            <div class="combo-admin-price">${money(c.price)}${c.regular ? ` <span class="small muted">(por separado ${money(c.regular)})</span>` : ''}</div>
          </div>
          <div class="combo-admin-status">
            ${c.active ? '<span class="badge approved">Publicado</span>' : '<span class="badge">Oculto</span>'}
            ${c.active && !c.available ? '<span class="badge rejected">Sin stock: no se puede pedir</span>' : ''}
          </div>
        </div>
        <ul class="combo-opts">${c.options.map((o) => `<li class="${o.available ? '' : 'off'}"><span>${esc(o.brand || '')}</span> ${esc(optionLabel(o))} <span class="muted small">${o.available ? `· hoy ${money(o.unit)}` : '· agotado'}</span></li>`).join('')}</ul>
        <div class="btn-row">
          <button class="btn sm" data-cedit="${c.id}">Editar</button>
          <button class="btn sm" data-cactive="${c.id}" data-on="${c.active ? 0 : 1}">${c.active ? 'Ocultar' : 'Publicar'}</button>
          <button class="btn sm ghost danger" data-cdel="${c.id}">Eliminar</button>
        </div>
      </div>`).join('')}</div>`
      : '<div class="empty">Aún no hay combos. Crea el primero, por ejemplo «Dúo Odyssey: 2 a elección».</div>'}`;
  const reload = () => adminCombos(body);
  $('#newCombo', body).addEventListener('click', () => comboForm({}, perfumes, reload));
  $$('[data-cedit]', body).forEach((b) => b.addEventListener('click', () => comboForm(combos.find((c) => c.id === Number(b.dataset.cedit)), perfumes, reload)));
  $$('[data-cactive]', body).forEach((b) => b.addEventListener('click', () => withBusy(b, async () => {
    await api(`/api/admin/combos/${b.dataset.cactive}/active`, { method: 'PATCH', body: { active: b.dataset.on === '1' } });
    toast(b.dataset.on === '1' ? 'Combo publicado' : 'Combo oculto');
    reload();
  })));
  $$('[data-cdel]', body).forEach((b) => b.addEventListener('click', () => {
    if (!confirm('¿Eliminar este combo? Los pedidos que ya se hicieron con él se conservan.')) return;
    withBusy(b, async () => {
      await api(`/api/admin/combos/${b.dataset.cdel}`, { method: 'DELETE' });
      toast('Combo eliminado');
      reload();
    });
  }));
}

function comboForm(c, perfumes, done) {
  const editing = Boolean(c.id);
  const decantsOf = (p) => { if (!p?.decants_on) return []; try { return JSON.parse(p.decants || '[]'); } catch { return []; } };
  const byId = Object.fromEntries(perfumes.map((p) => [p.id, p]));
  const brands = {};
  perfumes.forEach((p) => (brands[(p.brand || '').trim() || 'Otras marcas'] ||= []).push(p));
  const perfumeOptions = Object.keys(brands).sort((a, b) => a.localeCompare(b, 'es')).map((b) => `
    <optgroup label="${esc(b)}">${brands[b].map((p) => `<option value="${p.id}">${esc(p.name)}${p.size_ml ? ` (${p.size_ml} ml)` : ''}${p.active ? '' : ' — oculto'}</option>`).join('')}</optgroup>`).join('');
  const root = openModal(`
    <div class="eyebrow">${editing ? 'Editar' : 'Nuevo'} combo</div>
    <h3>${editing ? esc(c.name) : 'Crear combo'}</h3>
    <form class="form" id="comboForm">
      <div class="form-grid">
        <div class="field full"><label for="cb-name">Nombre *</label><input id="cb-name" name="name" required maxlength="120" value="${esc(c.name || '')}" placeholder="Ej: Dúo Odyssey"></div>
        <div class="field full"><label for="cb-desc">Descripción</label><input id="cb-desc" name="description" maxlength="500" value="${esc(c.description || '')}" placeholder="Ej: Llévate 2 Odyssey a elección"></div>
        <div class="field"><label for="cb-price">Precio del combo (Bs) *</label><input id="cb-price" name="price" type="number" min="0" step="0.01" required value="${esc(c.price ?? '')}" placeholder="Ej: 799"></div>
        <div class="field"><label>Tipo de combo</label>
          <div class="seg">
            <label><input type="radio" name="fixed" value="0" ${c.fixed ? '' : 'checked'}> El cliente elige</label>
            <label><input type="radio" name="fixed" value="1" ${c.fixed ? 'checked' : ''}> Combo fijo</label>
          </div></div>
        <div class="field" id="cb-pick-box"><label for="cb-pick">¿Cuántos elige el cliente?</label><input id="cb-pick" name="pick" type="number" min="1" max="10" value="${esc(c.fixed ? 2 : c.pick || 2)}"></div>
        <div class="field" id="cb-rep-box"><label class="checkbox" style="margin-top:1.6rem"><input type="checkbox" name="allow_repeat" ${c.id && !c.allow_repeat ? '' : 'checked'}> Puede repetir el mismo perfume</label></div>
        <div class="field full decant-box">
          <label id="cb-opts-label"></label>
          <div id="cb-rows" class="combo-rows"></div>
          <button type="button" class="btn sm" id="cb-add">+ Agregar perfume</button>
          <div class="small" id="cb-check"></div>
        </div>
        <div class="field full"><label for="cb-img">Imagen (opcional)</label>
          <div class="btn-row"><input id="cb-img" name="image" value="${esc(c.image || '')}" placeholder="Si no subes una, se arma con las fotos de los perfumes" readonly style="flex:1">
            <label class="btn sm">Subir<input type="file" id="cb-file" accept="image/*" hidden></label>
            <button type="button" class="btn sm ghost" id="cb-noimg">Quitar</button></div></div>
        <label class="checkbox full"><input type="checkbox" name="active" ${c.id && !c.active ? '' : 'checked'}> Publicado (se ve en la tienda)</label>
      </div>
      <div class="btn-row" style="margin-top:1rem">
        <button class="btn solid" type="submit">${editing ? 'Guardar cambios' : 'Crear combo'}</button>
        <button class="btn ghost" type="button" id="cb-cancel">Cancelar</button>
      </div>
    </form>`);
  const form = $('#comboForm', root);
  const rows = $('#cb-rows', root);
  const isFixed = () => form.fixed.value === '1';
  const unitOf = (p, ml) => {
    if (!p) return null;
    if (ml) return decantsOf(p).find((d) => Number(d.ml) === Number(ml))?.price ?? null;
    return p.suggested_price - Math.min(p.suggested_price, Math.max(0, p.discount_bs || 0));
  };
  const addRow = (o = {}) => {
    const row = document.createElement('div');
    row.className = 'combo-row';
    row.innerHTML = `
      <select data-cp aria-label="Perfume"><option value="">Elige un perfume…</option>${perfumeOptions}</select>
      <select data-cml aria-label="Presentación"></select>
      <button type="button" class="btn sm ghost danger" aria-label="Quitar">×</button>`;
    const sp = $('[data-cp]', row);
    const sm = $('[data-cml]', row);
    const fillMl = (ml) => {
      const p = byId[sp.value];
      sm.innerHTML = `<option value="">Sellado${p?.size_ml ? ` ${p.size_ml} ml` : ''}</option>${decantsOf(p).map((d) => `<option value="${d.ml}">Decant ${fmtMl(d.ml)} ml</option>`).join('')}`;
      sm.value = ml ? String(ml) : '';
    };
    sp.value = o.perfume_id ? String(o.perfume_id) : '';
    fillMl(o.ml);
    sp.addEventListener('change', () => { fillMl(null); check(); });
    sm.addEventListener('change', check);
    $('button', row).addEventListener('click', () => { row.remove(); check(); });
    rows.append(row);
  };
  const readRows = () => $$('.combo-row', rows)
    .map((r) => ({ perfume_id: Number($('[data-cp]', r).value), ml: Number($('[data-cml]', r).value) || null }))
    .filter((o) => o.perfume_id);
  // Revisión de precios: avisa si por separado sale igual o más barato que el combo.
  function check() {
    const fixed = isFixed();
    $('#cb-pick-box', root).hidden = fixed;
    $('#cb-rep-box', root).hidden = fixed;
    $('#cb-opts-label', root).textContent = fixed ? 'Perfumes que trae el combo' : 'Perfumes entre los que puede elegir';
    const opts = readRows();
    const price = Number(form.price.value) || 0;
    const units = opts.map((o) => unitOf(byId[o.perfume_id], o.ml)).filter((u) => u != null);
    const out = $('#cb-check', root);
    if (!opts.length || !price) { out.innerHTML = ''; return; }
    if (fixed) {
      const sum = units.reduce((a, b) => a + b, 0);
      out.innerHTML = sum > price
        ? `<span class="ok-text">Por separado hoy: ${money(sum)} · el cliente ahorra ${money(sum - price)}</span>`
        : `<span class="bf-red">Ojo: por separado hoy cuesta ${money(sum)}, igual o menos que el combo.</span>`;
      return;
    }
    const pick = Math.max(1, Math.floor(Number(form.pick.value)) || 1);
    const sorted = [...units].sort((a, b) => a - b);
    const cheapest = form.allow_repeat.checked ? (sorted[0] ?? 0) * pick : sorted.slice(0, pick).reduce((a, b) => a + b, 0);
    const priciest = form.allow_repeat.checked ? (sorted[sorted.length - 1] ?? 0) * pick : sorted.slice(-pick).reduce((a, b) => a + b, 0);
    if (!form.allow_repeat.checked && opts.length < pick) { out.innerHTML = `<span class="bf-red">Agrega al menos ${pick} perfumes para que elija ${pick} sin repetir.</span>`; return; }
    out.innerHTML = cheapest <= price
      ? `<span class="bf-red">Ojo: la elección más barata por separado cuesta ${money(cheapest)}, igual o menos que el combo (${money(price)}).</span>`
      : `<span class="ok-text">Por separado hoy: entre ${money(cheapest)} y ${money(priciest)} · el combo siempre conviene.</span>`;
  }
  (c.raw_options?.length ? c.raw_options : [{}, {}]).forEach(addRow);
  $('#cb-add', root).addEventListener('click', () => { addRow(); check(); });
  $$('input[name="fixed"]', root).forEach((r) => r.addEventListener('change', check));
  form.price.addEventListener('input', check);
  form.pick.addEventListener('input', check);
  form.allow_repeat.addEventListener('change', check);
  check();
  $('#cb-file', root).addEventListener('change', (e) => withBusy(null, async () => {
    const data = await readImageFile(e.target.files[0]);
    const { url } = await api('/api/admin/upload', { method: 'POST', body: { data } });
    form.image.value = url;
    toast('Imagen subida');
  }));
  $('#cb-noimg', root).addEventListener('click', () => { form.image.value = ''; });
  $('#cb-cancel', root).addEventListener('click', closeModal);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = {
      name: form.name.value,
      description: form.description.value,
      price: form.price.value,
      fixed: isFixed() ? 1 : 0,
      pick: form.pick.value,
      allow_repeat: form.allow_repeat.checked ? 1 : 0,
      options: readRows(),
      image: form.image.value,
      active: form.active.checked ? 1 : 0,
    };
    withBusy(e.submitter, async () => {
      await api(editing ? `/api/admin/combos/${c.id}` : '/api/admin/combos', { method: editing ? 'PUT' : 'POST', body: payload });
      closeModal();
      toast(editing ? 'Combo guardado' : 'Combo creado');
      done();
    });
  });
}


/* =================================================================
   App de administración (Android)
   ================================================================= */
const ADMIN_TABS = {
  resumen: 'Resumen', stock: 'Ventas y stock', catalogo: 'Catálogo', pedidos: 'Pedidos',
  combos: 'Combos', visitas: 'Visitas', sorteo: 'Sorteo', cuenta: 'Pagos y cuenta',
};
const MORE_TABS = ['combos', 'visitas', 'sorteo', 'cuenta'];
const APP_ICONS = {
  sales: '<path d="M4 4h16v16H4z"/><path d="M8 9h8M8 13h5M15.5 15.5l1.5 1.5 3-3"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
};

function renderAppTabbar(bar) {
  if (!state.user) { bar.innerHTML = ''; return; }
  const cur = state.tab.admin || 'resumen';
  const item = (tab, icon, label, count = 0) => `
    <a href="#/admin/${tab}" class="tab-item ${cur === tab ? 'active' : ''}">
      <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[icon] || APP_ICONS[icon]}</svg>
      ${count ? `<span class="tab-badge">${count}</span>` : ''}
      <span>${label}</span></a>`;
  bar.innerHTML = item('resumen', 'home', 'Inicio')
    + item('stock', 'sales', 'Ventas')
    + item('catalogo', 'grid', 'Catálogo')
    + item('pedidos', 'receipt', 'Pedidos', state.openOrders || 0)
    + `<a href="#" class="tab-item ${MORE_TABS.includes(cur) ? 'active' : ''}" data-app-more>
        <svg viewBox="0 0 24 24" aria-hidden="true">${APP_ICONS.more}</svg><span>Más</span></a>`;
}

function appMoreMenu() {
  const cur = state.tab.admin;
  const root = openModal(`
    <div class="eyebrow">Distinto Admin</div>
    <h3>Más opciones</h3>
    <div class="app-more">
      ${MORE_TABS.map((t) => `<a class="app-more-item ${cur === t ? 'active' : ''}" href="#/admin/${t}">${ADMIN_TABS[t]}</a>`).join('')}
      <a class="app-more-item" href="/" target="_blank" rel="noopener">Ver la tienda ↗</a>
      <button type="button" class="app-more-item danger" data-app-logout>Cerrar sesión</button>
    </div>`);
  $$('a[href^="#/admin/"]', root).forEach((a) => a.addEventListener('click', closeModal));
  $('[data-app-logout]', root).addEventListener('click', () => {
    if (!confirm('¿Cerrar sesión en la app?')) return;
    closeModal();
    logout();
  });
}

if (ADMIN_APP) {
  $('#tabbar').addEventListener('click', (e) => {
    if (!e.target.closest('[data-app-more]')) return;
    e.preventDefault();
    appMoreMenu();
  });
}


/* ---- Stock: dar de baja (no es venta) y proforma para WhatsApp ---- */
const perfumeLabel = (p) => [p.brand, p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · ');
const pagePrice = (p) => Math.max(0, (p.suggested_price || 0) - Math.max(0, p.discount_bs || 0));
const perfumeOptions = (perfumes, withStock) => perfumes
  .map((p) => `<option value="${p.id}">${esc(perfumeLabel(p))}${withStock && p.stock != null ? ` (stock: ${p.stock})` : ''}</option>`).join('');

// Filas de perfumes reutilizables (perfume + cantidad [+ precio]).
function lineRows(form, { tpl, onChange = () => {} }) {
  const box = $('[data-lines]', form);
  const add = () => {
    box.insertAdjacentHTML('beforeend', tpl);
    const line = box.lastElementChild;
    $$('select, input', line).forEach((el) => el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => onChange(line, el)));
    $('[data-remove-line]', line).addEventListener('click', () => { line.remove(); sync(); onChange(); });
    sync();
    return line;
  };
  const sync = () => $$('[data-remove-line]', box).forEach((b) => { b.disabled = $$('.op-line', box).length === 1; });
  $('[data-add-line]', form).addEventListener('click', () => { add(); onChange(); });
  add();
  return { lines: () => $$('.op-line', box), add, clear: () => { box.innerHTML = ''; add(); } };
}

function writeoffCard(perfumes, history, today) {
  if (!perfumes.length) return '';
  return `
    <div class="card op-card op-baja">
      <div>
        <div class="eyebrow" style="margin:0">No es una venta</div>
        <h3 style="margin:0.3rem 0">Dar de baja del stock</h3>
        <p class="small muted" style="margin:0">Para los frascos que abres para <strong>decants</strong> (o probadores, dañados…). Se descuentan del inventario con su costo de compra, pero <strong>no cuentan como venta</strong> ni suman al total vendido.</p>
      </div>
      <form class="op-form" id="bajaForm">
        <div class="op-head small muted baja-head"><span>Perfume</span><span>Cant.</span><span></span></div>
        <div class="op-lines" data-lines></div>
        <button type="button" class="btn sm" data-add-line>+ Agregar otro perfume</button>
        <div class="op-foot">
          <div class="field"><label>Motivo</label>
            <select name="reason">
              <option>Abierto para decants</option><option>Probador</option><option>Dañado o vencido</option><option>Regalo o muestra</option><option>Otro</option>
            </select></div>
          <div class="field"><label>Fecha</label><input type="date" name="written_at" value="${today}" required></div>
          <div class="field"><label>Nota (opcional)</label><input name="note" maxlength="200" placeholder="Ej: frasco para decants de 5 y 10 ml"></div>
          <button class="btn solid" type="submit">Dar de baja</button>
        </div>
      </form>
      ${history.length ? `
        <details class="sale-history">
          <summary class="small">Últimas bajas (${history.length})</summary>
          <ul class="op-history">
            ${history.map((h) => `<li>
              <div><strong>${fmtDay(h.date)}</strong> · <span class="muted">${esc(h.note)}</span>
                <div class="small muted">${h.lines.map((l) => `${l.quantity} × ${esc(l.perfume_name)}${l.unit_cost != null ? ` · costo ${money(l.unit_cost)} c/u` : ''}`).join('<br>')}</div></div>
              <div class="op-hist-right"><button type="button" class="btn sm ghost" data-undo-baja="${h.id}">↩ Deshacer</button></div>
            </li>`).join('')}
          </ul>
        </details>` : ''}
    </div>`;
}

function bindWriteoff(body, byId, reload) {
  const form = $('#bajaForm', body);
  if (!form) return;
  const options = perfumeOptions(Object.values(byId), true);
  const rows = lineRows(form, { tpl: `
    <div class="op-line baja-line">
      <select data-l="perfume_id" required aria-label="Perfume"><option value="">Elige un perfume…</option>${options}</select>
      <input data-l="quantity" type="number" min="1" step="1" value="1" required aria-label="Cantidad">
      <button type="button" class="btn sm ghost danger" data-remove-line aria-label="Quitar">×</button>
    </div>` });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const items = rows.lines().map((l) => ({ perfume_id: $('[data-l="perfume_id"]', l).value, quantity: $('[data-l="quantity"]', l).value }));
    const list = items.map((it) => `${it.quantity} × ${perfumeLabel(byId[it.perfume_id] || {})}`).join('\n');
    if (!confirm(`¿Dar de baja del stock?\n\n${list}\n\nMotivo: ${form.reason.value}\n(No cuenta como venta)`)) return;
    withBusy(e.submitter, async () => {
      const res = await api('/api/admin/writeoffs', { method: 'POST', body: { ...formData(form), items } });
      toast(`Baja registrada${res.cost != null ? ` · costo ${money(res.cost)}` : ''}`);
      reload();
    });
  });
  $$('[data-undo-baja]', body).forEach((b) => b.addEventListener('click', () => {
    if (!confirm('¿Deshacer esta baja? Las unidades vuelven al stock.')) return;
    withBusy(b, async () => {
      await api(`/api/admin/writeoffs/${b.dataset.undoBaja}`, { method: 'DELETE' });
      toast('Baja deshecha: las unidades volvieron al stock');
      reload();
    });
  }));
}

function proformaCard(perfumes) {
  if (!perfumes.length) return '';
  return `
    <div class="card op-card op-proforma">
      <div>
        <div class="eyebrow" style="margin:0">Para clientes por cantidad</div>
        <h3 style="margin:0.3rem 0">Proforma para WhatsApp</h3>
        <p class="small muted" style="margin:0">Arma el detalle con tu precio especial por unidad, subtotales y total, y envíalo por WhatsApp o cópialo. <strong>No guarda nada ni toca el stock.</strong></p>
      </div>
      <form class="op-form" id="proformaForm">
        <div class="field"><label>Cliente (opcional)</label><input name="client" maxlength="80" placeholder="Ej: Juan Pérez"></div>
        <div class="op-head small muted"><span>Perfume</span><span>Cant.</span><span>Precio c/u (Bs)</span><span>Subtotal</span><span></span></div>
        <div class="op-lines" data-lines></div>
        <button type="button" class="btn sm" data-add-line>+ Agregar otro perfume</button>
        <div class="op-foot pf-foot">
          <div class="field"><label>Válida por</label>
            <select name="days"><option value="3">3 días</option><option value="7" selected>7 días</option><option value="15">15 días</option><option value="30">30 días</option></select></div>
          <div class="field"><label>Celular del cliente (opcional)</label><input name="phone" type="tel" placeholder="Ej: 70012345"></div>
          <div class="field full"><label>Nota (opcional)</label><input name="note" maxlength="200" placeholder="Ej: entrega en 48 h · pago por QR o transferencia"></div>
          <label class="checkbox full"><input type="checkbox" name="show_normal" checked> Mostrar el precio normal y cuánto ahorra</label>
          <div class="op-total"><span class="muted small">Total</span><strong data-total>${money(0)}</strong></div>
        </div>
        <div class="field"><label>Texto para enviar</label><textarea id="pfText" rows="12" readonly></textarea></div>
        <div class="btn-row">
          <button type="button" class="btn solid" id="pfWa">Enviar por WhatsApp</button>
          <button type="button" class="btn" id="pfCopy">Copiar texto</button>
          <button type="button" class="btn" id="pfSale">✓ Pasar a venta</button>
          <button type="button" class="btn ghost" id="pfClear">Nueva proforma</button>
        </div>
      </form>
    </div>`;
}

function bindProforma(body, byId) {
  const form = $('#proformaForm', body);
  if (!form) return;
  const options = perfumeOptions(Object.values(byId), true);
  const num = (n) => (Number(n) % 1 ? Number(n).toLocaleString('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Number(n).toLocaleString('es-BO'));
  const bs = (n) => `Bs ${num(n)}`;
  const readLines = () => rows.lines().map((l) => {
    const p = byId[$('[data-l="perfume_id"]', l).value];
    const qty = Math.max(0, Math.floor(Number($('[data-l="quantity"]', l).value) || 0));
    const price = Math.max(0, Number($('[data-l="price"]', l).value) || 0);
    return p && qty && price ? { p, qty, price, sub: qty * price, normal: pagePrice(p) } : null;
  });
  const build = () => {
    const lines = readLines();
    rows.lines().forEach((l, i) => { $('[data-sub]', l).textContent = lines[i] ? money(lines[i].sub) : ''; });
    const ok = lines.filter(Boolean);
    const total = ok.reduce((n, l) => n + l.sub, 0);
    const units = ok.reduce((n, l) => n + l.qty, 0);
    const savings = ok.reduce((n, l) => n + Math.max(0, l.normal - l.price) * l.qty, 0);
    $('[data-total]', form).textContent = money(total);
    if (!ok.length) { $('#pfText', form).value = ''; return ''; }
    const showNormal = form.show_normal.checked;
    const wa = String(settingsCache?.whatsapp || '59163626511').replace(/^591/, '');
    const out = [
      '*PROFORMA · DISTINTO SCZ*',
      form.client.value.trim() ? `Cliente: ${form.client.value.trim()}` : null,
      `Fecha: ${new Date().toLocaleDateString('es-BO')}`,
      '',
      ...ok.flatMap((l, i) => [
        `${i + 1}) *${[l.p.brand, l.p.name, l.p.size_ml ? `${l.p.size_ml} ml` : ''].filter(Boolean).join(' ')}*`,
        `   ${l.qty} × ${bs(l.price)} = *${bs(l.sub)}*`,
        showNormal && l.normal > l.price ? `   _Precio normal: ${bs(l.normal)} c/u_` : null,
        '',
      ]),
      '──────────────',
      `Cantidad: ${units} ${units === 1 ? 'perfume' : 'perfumes'}`,
      `*TOTAL: ${bs(total)}*`,
      showNormal && savings > 0 ? `Ahorras ${bs(savings)} frente al precio normal` : null,
      '',
      form.note.value.trim() || null,
      `Precios válidos por ${form.days.value} días, sujetos a disponibilidad de stock.`,
      '',
      'Distinto SCZ · Perfumes originales',
      `📲 WhatsApp ${wa} · www.distintoscz.shop`,
    ].filter((x) => x !== null);
    const textOut = out.join('\n').replace(/\n{3,}/g, '\n\n');
    $('#pfText', form).value = textOut;
    return textOut;
  };
  const rows = lineRows(form, {
    tpl: `
    <div class="op-line">
      <select data-l="perfume_id" aria-label="Perfume"><option value="">Elige un perfume…</option>${options}</select>
      <input data-l="quantity" type="number" min="1" step="1" value="1" aria-label="Cantidad">
      <input data-l="price" type="number" min="0" step="0.01" aria-label="Precio c/u" placeholder="Precio c/u">
      <span class="op-sub muted small" data-sub></span>
      <button type="button" class="btn sm ghost danger" data-remove-line aria-label="Quitar">×</button>
    </div>`,
    onChange: (line, el) => {
      // Al elegir el perfume se pone su precio de la página; luego lo cambias por tu precio especial.
      if (el?.dataset.l === 'perfume_id') {
        const p = byId[el.value];
        $('[data-l="price"]', line).value = p ? pagePrice(p) : '';
      }
      build();
    },
  });
  $$('input:not([data-l]), select:not([data-l])', form).forEach((el) => el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', build));
  const need = () => { const t = build(); if (!t) toast('Elige al menos un perfume con su cantidad y precio', true); return t; };
  $('#pfWa', form).addEventListener('click', () => {
    const t = need();
    if (!t) return;
    const url = form.phone.value.trim() ? waLink(form.phone.value.trim(), t) : `https://wa.me/?text=${encodeURIComponent(t)}`;
    if (window.DistintoApp?.openExternal) window.DistintoApp.openExternal(url);
    else window.open(url, '_blank', 'noopener');
  });
  $('#pfCopy', form).addEventListener('click', async () => {
    const t = need();
    if (!t) return;
    try { await navigator.clipboard.writeText(t); toast('Proforma copiada: pégala en WhatsApp'); }
    catch { const ta = $('#pfText', form); ta.removeAttribute('readonly'); ta.select(); document.execCommand('copy'); ta.setAttribute('readonly', ''); toast('Proforma copiada'); }
  });
  // El cliente aceptó: se llevan los perfumes y precios al formulario de venta para registrarla.
  $('#pfSale', form).addEventListener('click', () => {
    if (!need()) return;
    const sale = $('#saleForm', body);
    if (!sale?._fill) return;
    const ok = readLines().filter(Boolean);
    sale._fill(ok.map((l) => ({ perfume_id: l.p.id, quantity: l.qty, price: l.price })));
    if (sale.note) sale.note.value = ['Proforma', form.client.value.trim()].filter(Boolean).join(' · ');
    sale.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const card = sale.closest('.op-card');
    card?.classList.add('row-flash');
    setTimeout(() => card?.classList.remove('row-flash'), 1600);
    toast('Listo: revisa la venta y toca «Registrar venta»');
  });
  $('#pfClear', form).addEventListener('click', () => { form.reset(); rows.clear(); build(); });
}


/* ---- Presentación del sorteo: cuenta regresiva de 5 segundos y el código ganador ---- */
function raffleShow(result, { test = false, replay = false, onClose } = {}) {
  const old = $('#raffleShow');
  if (old) old.remove();
  const winners = [...result.winners].sort((a, b) => a.rank - b.rank);
  const pool = result.pool?.length ? result.pool : winners.map((w) => w.code);
  const shortName = (n) => { const [a, b] = String(n || '').trim().split(/\s+/); return [a, b ? `${b[0]}.` : ''].filter(Boolean).join(' '); };
  const stage = document.createElement('div');
  stage.id = 'raffleShow';
  stage.className = `raffle-show${test ? ' is-test' : ''}`;
  stage.innerHTML = `
    ${test ? '<div class="rs-test">PRUEBA · no se guarda nada ni se publica</div>' : ''}
    <button type="button" class="rs-close" aria-label="Cerrar">×</button>
    <div class="rs-inner">
      <img src="/img/emblem.png" alt="" class="rs-logo">
      <div class="rs-eyebrow">Gran sorteo · Distinto SCZ</div>
      <div class="rs-prize" id="rsPrize"></div>
      <div class="rs-meta" id="rsMeta"></div>
      <div class="rs-count" id="rsCount"></div>
      <div class="rs-code" id="rsCode"></div>
      <div class="rs-name" id="rsName"></div>
      <div class="rs-actions" id="rsActions"></div>
    </div>`;
  document.body.append(stage);
  document.body.style.overflow = 'hidden';
  try { stage.requestFullscreen?.().catch(() => {}); } catch { /* sin pantalla completa */ }

  // Sonidos cortos (si el celular no los permite, el sorteo sigue igual).
  let audio = null;
  const beep = (freq, dur = 0.12, vol = 0.18) => {
    try {
      audio ||= new (window.AudioContext || window.webkitAudioContext)();
      const o = audio.createOscillator();
      const g = audio.createGain();
      o.frequency.value = freq; o.type = 'sine';
      g.gain.setValueAtTime(vol, audio.currentTime);
      g.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + dur);
      o.connect(g).connect(audio.destination);
      o.start(); o.stop(audio.currentTime + dur);
    } catch { /* sin sonido */ }
  };

  let timers = [];
  const later = (fn, ms) => timers.push(setTimeout(fn, ms));
  const stopAll = () => { timers.forEach(clearTimeout); timers.forEach(clearInterval); timers = []; };
  const close = () => {
    stopAll();
    try { if (document.fullscreenElement) document.exitFullscreen(); } catch { /* nada */ }
    stage.remove();
    document.body.style.overflow = '';
    onClose?.();
  };
  $('.rs-close', stage).addEventListener('click', close);

  const play = (i) => {
    stopAll();
    const w = winners[i];
    stage.classList.remove('revealed');
    $('#rsPrize', stage).textContent = `${winners.length > 1 ? `${PLACE[i] || `Premio ${i + 1}`} · ` : ''}${w.prize}`;
    $('#rsMeta', stage).textContent = `${w.inPlay ?? result.codes} códigos participando`;
    $('#rsName', stage).textContent = '';
    $('#rsActions', stage).innerHTML = '';
    const code = $('#rsCode', stage);
    const count = $('#rsCount', stage);
    // Mientras cuenta, pasan los códigos a toda velocidad.
    const spin = setInterval(() => { code.textContent = pool[Math.floor(Math.random() * pool.length)]; }, 70);
    timers.push(spin);
    let n = 5;
    const tick = () => {
      count.textContent = n;
      count.classList.remove('pop'); void count.offsetWidth; count.classList.add('pop');
      beep(660, 0.1);
      if (n === 1) return;
      n -= 1;
      later(tick, 1000);
    };
    count.textContent = '';
    n = 5;
    tick();
    later(() => {
      clearInterval(spin);
      count.textContent = '';
      code.textContent = w.code;
      $('#rsName', stage).textContent = test ? `${shortName(w.name)} · ${w.phone ? `cel. •••• ${String(w.phone).replace(/\D/g, '').slice(-3)}` : ''}` : shortName(w.name);
      stage.classList.add('revealed');
      [523, 659, 784, 1047].forEach((f, k) => later(() => beep(f, 0.35, 0.22), k * 140));
      const next = i + 1 < winners.length;
      $('#rsActions', stage).innerHTML = `
        ${next ? `<button type="button" class="btn solid" data-rs-next>Siguiente premio: ${esc(winners[i + 1].prize)} →</button>` : ''}
        ${!next && test ? '<button type="button" class="btn solid" data-rs-again>↻ Repetir la prueba</button>' : ''}
        ${!next ? '<button type="button" class="btn" data-rs-close>Terminar</button>' : ''}`;
      $('[data-rs-next]', stage)?.addEventListener('click', () => play(i + 1));
      $('[data-rs-close]', stage)?.addEventListener('click', close);
      $('[data-rs-again]', stage)?.addEventListener('click', async (e) => {
        e.currentTarget.disabled = true;
        try {
          const fresh = await api('/api/admin/raffle/test', { method: 'POST' });
          winners.splice(0, winners.length, ...fresh.winners);
          play(0);
        } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
      });
    }, 5000);
  };
  // Antes de empezar: pantalla de inicio con el botón grande.
  $('#rsPrize', stage).textContent = winners.map((w) => w.prize).join(' · ');
  $('#rsMeta', stage).textContent = `${result.codes} códigos registrados · ${result.people} participantes${replay ? ' · resultado guardado' : ''}`;
  $('#rsActions', stage).innerHTML = `<button type="button" class="btn solid rs-start">▶ ${replay ? 'Mostrar ganadores' : 'Empezar sorteo'}</button>`;
  $('.rs-start', stage).addEventListener('click', () => play(0));
}


/* ---- Buscador de perfumes en las filas de venta, compra, baja y proforma ---- */
// Cada <select data-l="perfume_id"> se muestra como un cuadro donde se escribe para buscar.
// El <select> sigue guardando el valor, así el resto del panel funciona igual.
const normText = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function perfumePicker(select) {
  if (select.dataset.picker) return;
  select.dataset.picker = '1';
  const required = select.required;
  select.required = false;
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');
  select.classList.add('pp-native');
  const wrap = document.createElement('div');
  wrap.className = 'pp';
  select.before(wrap);
  wrap.append(select);
  wrap.insertAdjacentHTML('beforeend', `
    <input type="search" class="pp-input" placeholder="🔍 Escribe para buscar el perfume…" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" aria-label="Buscar perfume" role="combobox" aria-expanded="false">
    <div class="pp-list" role="listbox" hidden></div>`);
  const input = $('.pp-input', wrap);
  const list = $('.pp-list', wrap);
  const options = [...select.options].filter((o) => o.value).map((o) => {
    const m = /^(.*?)(\s*\(stock: (-?\d+)\))?$/.exec(o.textContent);
    return { value: o.value, label: o.textContent, name: m[1], stock: m[3] ?? null, key: normText(o.textContent) };
  });
  const labelOf = (v) => options.find((o) => o.value === v)?.name || '';
  let typed = false;
  let active = 0;
  let shown = [];
  const validate = () => input.setCustomValidity(required && !select.value ? 'Elige un perfume de la lista' : '');
  const sync = () => { input.value = labelOf(select.value); validate(); };
  // La lista usa el espacio libre entre el cuadro y el teclado / el menú de abajo.
  const fit = () => {
    const vh = window.visualViewport?.height || window.innerHeight;
    const bar = $('#tabbar')?.offsetHeight && getComputedStyle($('#tabbar')).display !== 'none' ? $('#tabbar').offsetHeight : 0;
    const free = vh - input.getBoundingClientRect().bottom - bar - 12;
    list.style.maxHeight = `${Math.max(150, Math.min(320, free))}px`;
  };
  const open = () => { list.hidden = false; input.setAttribute('aria-expanded', 'true'); fit(); };
  // En el celular, subir el cuadro hacia arriba de la pantalla para que la lista se vea entera.
  const lift = () => {
    if (window.innerWidth > 720) return;
    const top = $('#topbar')?.offsetHeight || 0;
    const y = input.getBoundingClientRect().top + window.scrollY - top - 12;
    window.scrollTo({ top: y, behavior: 'smooth' });
    setTimeout(fit, 350);
  };
  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); };
  const render = () => {
    const words = typed ? normText(input.value).split(/\s+/).filter(Boolean) : [];
    shown = options.filter((o) => words.every((w) => o.key.includes(w))).slice(0, 60);
    if (active >= shown.length) active = 0;
    list.innerHTML = shown.length
      ? shown.map((o, i) => `<button type="button" class="pp-opt ${i === active ? 'active' : ''} ${o.value === select.value ? 'sel' : ''}" data-v="${o.value}" role="option">
          <span>${esc(o.name)}</span>${o.stock != null ? `<span class="pp-stock ${Number(o.stock) <= 0 ? 'out' : ''}">stock ${esc(o.stock)}</span>` : ''}</button>`).join('')
      : '<div class="pp-empty">No hay perfumes con ese nombre</div>';
    open();
    $('.pp-opt.active', list)?.scrollIntoView({ block: 'nearest' });
  };
  const choose = (v) => {
    select.value = v;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
    close();
    typed = false;
  };
  input.addEventListener('focus', () => {
    typed = false; active = 0; render();
    setTimeout(() => input.select(), 0);
    lift();
    setTimeout(lift, 400); // otra vez cuando ya abrió el teclado
  });
  input.addEventListener('input', () => {
    typed = true;
    active = 0;
    // Si cambias el texto, el perfume elegido antes deja de estar elegido hasta que toques otro.
    if (select.value && input.value !== labelOf(select.value)) {
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      validate();
    }
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (list.hidden) { render(); return; }
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length);
      render();
    } else if (e.key === 'Enter') {
      if (!list.hidden && shown[active]) { e.preventDefault(); choose(shown[active].value); }
    } else if (e.key === 'Escape') {
      close();
      sync();
    }
  });
  // pointerdown + preventDefault: el toque elige el perfume antes de que el cuadro pierda el foco.
  list.addEventListener('pointerdown', (e) => e.preventDefault());
  list.addEventListener('click', (e) => {
    const opt = e.target.closest('.pp-opt');
    if (opt) choose(opt.dataset.v);
  });
  input.addEventListener('blur', () => setTimeout(() => { close(); sync(); }, 120));
  select._ppSync = sync;
  sync();
}
// Se activa solo en cada fila nueva (venta, compra, baja y proforma).
new MutationObserver((records) => {
  for (const r of records) {
    for (const n of r.addedNodes) {
      if (n.nodeType !== 1) continue;
      if (n.matches?.('select[data-l="perfume_id"]')) perfumePicker(n);
      n.querySelectorAll?.('select[data-l="perfume_id"]').forEach(perfumePicker);
    }
  }
}).observe(document.body, { childList: true, subtree: true });


/* ---- Panel: menú "Lo nuevo" y "El mejor regalo" (vitrinas del inicio) ---- */
const SHOW_LISTS = {
  new: { title: '✨ Lo nuevo', on: 'Agregado a «Lo nuevo»', off: 'Quitado de «Lo nuevo»' },
  gift: { title: '🎁 El mejor regalo para esta Navidad', on: 'Agregado a «El mejor regalo»', off: 'Quitado de «El mejor regalo»' },
  presale: { title: '⏳ Preventa', on: 'Agregado a la preventa', off: 'Quitado de la preventa' },
};
function showcaseCard(perfumes) {
  if (!perfumes.length) return '';
  const fresh = perfumes.filter((p) => p.new_rank).sort((a, b) => a.new_rank - b.new_rank);
  const gifts = perfumes.filter((p) => p.gift);
  const pre = perfumes.filter((p) => p.presale);
  const endTxt = xmasEnd().toLocaleDateString('es-BO', { day: 'numeric', month: 'long', timeZone: 'America/La_Paz' });
  const xmasOn = xmasOnAdmin();
  const pills = (list, key) => list.length
    ? list.map((p) => `<span class="sc-pill ${p.active ? '' : 'is-hidden'}">${p.image ? `<img src="${esc(p.image)}" alt="">` : '<i></i>'}<span class="sc-name">${esc(p.name)}<small>${esc(p.brand || '')}${p.active ? '' : ' · oculto'}</small></span>
        <button type="button" data-sc-del="${key}" data-pid="${p.id}" aria-label="Quitar ${esc(p.name)}">×</button></span>`).join('')
    : '<span class="small muted">Todavía no elegiste ninguno.</span>';
  const options = perfumes.map((p) => `<option value="${p.id}">${esc(`${p.name} · ${p.brand || ''}`)}</option>`).join('');
  const block = (key, list, help) => `
    <div class="sc-block">
      <div class="sc-head"><strong>${SHOW_LISTS[key].title}</strong> <span class="small muted">(${list.length})</span></div>
      <p class="small muted sc-help">${help}</p>
      <div class="sc-pills">${pills(list, key)}</div>
      <div class="sc-add"><select data-sc-pick="${key}" data-l="perfume_id" aria-label="Elegir perfume"><option value="">Elige un perfume…</option>${options}</select>
        <button type="button" class="btn sm solid" data-sc-add="${key}">Agregar</button></div>
    </div>`;
  return `
    <details class="card showcase-card" open>
      <summary><span class="eyebrow" style="margin:0">Lo nuevo y preventa</span>
        <span class="small muted">· secciones del inicio</span>
        <span class="badge">${fresh.length} ${fresh.length === 1 ? 'nuevo' : 'nuevos'}</span><span class="badge">${pre.length} en preventa</span>${xmasOn ? `<span class="badge">${gifts.length} ${gifts.length === 1 ? 'regalo' : 'regalos'}</span>` : ''}</summary>
      <div class="sc-grid">
        ${block('new', fresh, 'Los perfumes que acaban de llegar: salen en el inicio, con la etiqueta «Nuevo» y en el botón «✨ Lo nuevo» del catálogo. El último que agregues va primero.')}
        ${block('presale', pre, presaleHelp())}
        ${xmasOn ? block('gift', gifts, `Reemplaza a «Los más vendidos» en el inicio hasta el ${endTxt}; después vuelve sola «Los más vendidos». Si no eliges ninguno, se muestran los más vendidos.`) : ''}
        ${xmasOn ? heroBlock(perfumes, xmasOn) : ''}
      </div>
    </details>`;
}
// Perfume grande de la portada de Navidad (inicio). Vacío = se elige solo.
function heroBlock(perfumes, xmasOn) {
  const cur = perfumes.find((p) => String(p.id) === String(settingsCache?.xmas_hero || '') && p.image);
  const options = perfumes.filter((p) => p.image).map((p) => `<option value="${p.id}">${esc(`${p.name} · ${p.brand || ''}`)}</option>`).join('');
  return `
    <div class="sc-block sc-hero">
      <div class="sc-head"><strong>🖼 Perfume de la portada</strong></div>
      <p class="small muted sc-help">El perfume grande del arco con moño, arriba del inicio${xmasOn ? '' : ' (se ve solo mientras está el tema de Navidad)'}. Solo aparecen los que tienen foto.</p>
      <div class="sc-pills">${cur
        ? `<span class="sc-pill ${cur.active ? '' : 'is-hidden'}"><img src="${esc(cur.image)}" alt=""><span class="sc-name">${esc(cur.name)}<small>${esc(cur.brand || '')}${cur.active ? '' : ' · oculto'}</small></span>
            <button type="button" data-hero-auto aria-label="Volver a automático">×</button></span>`
        : '<span class="small muted">Automático: un regalo de Navidad, si no un más vendido, si no el más caro.</span>'}</div>
      <div class="sc-add"><select data-hero-pick data-l="perfume_id" aria-label="Elegir perfume de la portada"><option value="">Elige un perfume…</option>${options}</select>
        <button type="button" class="btn sm solid" data-hero-set>Poner en portada</button></div>
    </div>`;
}

function bindShowcase(body) {
  const setHero = (id, btn) => withBusy(btn, async () => {
    settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: { xmas_hero: id } })).settings;
    toast(id ? 'Listo: ese perfume sale en la portada' : 'La portada vuelve a elegirse sola');
    reloadCatalog();
  });
  $('[data-hero-set]', body)?.addEventListener('click', (e) => {
    const pick = $('[data-hero-pick]', body);
    if (!pick.value) return toast('Elige un perfume primero');
    setHero(pick.value, e.currentTarget);
  });
  $('[data-hero-auto]', body)?.addEventListener('click', (e) => setHero('', e.currentTarget));
  const set = (key, id, on, btn) => withBusy(btn, async () => {
    await api(`/api/admin/perfumes/${id}/showcase`, { method: 'PATCH', body: { list: key, on } });
    toast(on ? SHOW_LISTS[key].on : SHOW_LISTS[key].off);
    reloadCatalog(id);
  });
  $$('[data-show]', body).forEach((b) => b.addEventListener('click', () => set(b.dataset.show, b.dataset.pid, !b.classList.contains('on'), b)));
  $$('[data-sc-del]', body).forEach((b) => b.addEventListener('click', () => set(b.dataset.scDel, b.dataset.pid, false, b)));
  $$('[data-sc-add]', body).forEach((b) => b.addEventListener('click', () => {
    const pick = $(`[data-sc-pick="${b.dataset.scAdd}"]`, body);
    if (!pick.value) return toast('Elige un perfume primero');
    set(b.dataset.scAdd, pick.value, true, b);
  }));
}

/* ---- Panel: a qué pestaña (Diseñador / Árabe / Nicho) va cada marca ---- */
function brandLinesCard(perfumes) {
  if (!perfumes.length) return '';
  const map = brandLineMap();
  const brands = {};
  perfumes.forEach((p) => {
    const k = brandKey(p.brand);
    if (!k) return;
    (brands[k] ||= { name: niceBrand(p.brand), n: 0 }).n += 1;
  });
  const keys = Object.keys(brands).sort((a, b) => brands[a].name.localeCompare(brands[b].name, 'es'));
  const missing = keys.filter((k) => !map[k]);
  return `
    <details class="card brand-lines" ${missing.length ? 'open' : ''}>
      <summary><span class="eyebrow" style="margin:0">Pestañas del catálogo</span>
        <span class="small muted">· a qué pestaña va cada marca (Diseñador, Árabe o Nicho)</span>
        ${missing.length ? `<span class="badge pending">${missing.length} sin clasificar</span>` : ''}</summary>
      ${missing.length ? `<p class="small" style="color:var(--warn)">⚠ ${missing.map((k) => esc(brands[k].name)).join(', ')} ${missing.length === 1 ? 'no tiene' : 'no tienen'} pestaña: por ahora se ${missing.length === 1 ? 'muestra' : 'muestran'} en Árabe. Elige la correcta y guarda.</p>` : ''}
      <form id="brandLinesForm" class="brand-lines-grid">
        ${keys.map((k) => `
          <label class="brand-line-row ${map[k] ? '' : 'is-missing'}"><span>${esc(brands[k].name)} <span class="muted small">(${brands[k].n})</span></span>
            <select data-brand="${esc(k)}">
              ${LINES.map(([v, label]) => `<option value="${v}" ${(map[k] || 'arabe') === v ? 'selected' : ''}>${label}</option>`).join('')}
            </select></label>`).join('')}
        <div class="brand-lines-foot"><button class="btn solid" type="submit">Guardar pestañas</button></div>
      </form>
    </details>`;
}

function bindBrandLines(body, perfumes) {
  const form = $('#brandLinesForm', body);
  if (!form) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    // Se guarda solo lo que difiere de la clasificación inicial.
    const out = {};
    $$('select[data-brand]', form).forEach((s) => { if (DEFAULT_BRAND_LINES[s.dataset.brand] !== s.value) out[s.dataset.brand] = s.value; });
    withBusy(e.submitter, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: { brand_lines: out } })).settings;
      toast('Pestañas del catálogo guardadas');
      reloadCatalog();
    });
  });
}


/* =================================================================
   Tema de Navidad "travieso" (diseño propio: lima ácido, rojo y dorado)
   ================================================================= */
// Frases del banner: lo que va entre *asteriscos* se resalta.
const XMAS_PHRASES = [
  'Este año la Navidad huele *DISTINTO*',
  'Pórtate mal. *Huele bien.*',
  'En la lista de los traviesos también se *huele rico*',
  '¿Regalo de compromiso? No. Regala algo *DISTINTO*.',
];
function xmasEnd() { return new Date(`${settingsCache?.xmas_end || '2027-01-06T23:59'}:00-04:00`); }
function xmasActive() { return !ADMIN_APP && settingsCache?.xmas !== '0' && settingsCache?.ny === '0' && Date.now() < xmasEnd().getTime(); }
function xmasPhrase() {
  const v = settingsCache?.xmas_phrase ?? '0';
  return /^\d$/.test(v) ? XMAS_PHRASES[Number(v)] || XMAS_PHRASES[0] : v;
}
const xmasMarkup = (t) => esc(t).replace(/\*(.+?)\*/g, '<em class="xm-hl">$1</em>');

// Esfera navideña realista (imagen renderizada propia), colgada un poco torcida a propósito.
function xmasBauble(color, tilt, len) {
  return `<span class="xm-bauble" style="--tilt:${tilt}deg;--len:${len}px" aria-hidden="true"><img src="/img/xmas-ball-${color}.png" alt="" decoding="async"></span>`;
}


// Moño de satén propio (para el arco de la portada).
const XM_BOW = `<svg class="xm-arch-bow" viewBox="0 0 96 64" aria-hidden="true"><defs>
  <linearGradient id="xbS" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e3293f"/><stop offset=".55" stop-color="#a80f26"/><stop offset="1" stop-color="#6e0817"/></linearGradient>
  <linearGradient id="xbG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff0b8"/><stop offset=".5" stop-color="#c99a45"/><stop offset="1" stop-color="#f3d98f"/></linearGradient></defs>
  <path d="M48 24C34 2 6 2 8 19s27 16 40 8z" fill="url(#xbS)"/><path d="M48 24c14-22 42-22 40-5s-27 16-40 8z" fill="url(#xbS)"/>
  <path d="M16 14c8-4 18 0 26 8M80 14c-8-4-18 0-26 8" stroke="#ff8494" stroke-opacity=".55" fill="none" stroke-width="2"/>
  <path d="M43 28L30 62l9-4 6 6 4-34zM53 28l13 34-9-4-6 6-4-34z" fill="url(#xbS)"/><ellipse cx="48" cy="25" rx="8" ry="7" fill="url(#xbG)"/></svg>`;

// Frase con lámina dorada; lo que va entre *asteriscos* sale en lima.
const xmasFoilMarkup = (t) => String(t).split('*').map((part, i) => (!part ? '' : i % 2 ? `<em class="xm-hl">${esc(part)}</em>` : `<span class="xm-foil">${esc(part)}</span>`)).join('');

// Portada de campaña navideña del inicio (el perfume se completa cuando llega el catálogo).
function xmasHero() {
  return `
    <section class="xm-hero">
      <div class="xm-hang">${xmasBauble('red', -12, 40)}${xmasBauble('gold', 8, 64)}${xmasBauble('ivory', -5, 22)}</div>
      <div class="xm-hero-copy">
        <div class="xm-hero-kicker">Edición Navidad</div>
        <h1 class="xm-hero-title">${xmasFoilMarkup(xmasPhrase())}</h1>
        <p>Perfumes originales para regalar (o para regalarte). Envíos a toda Bolivia.</p>
        <div class="hero-actions">
          <a class="btn solid" href="#/catalogo">Elegir mi regalo</a>
          <a class="btn" href="#/catalogo?ofertas">Ver ofertas</a>
        </div>
      </div>
      <div class="xm-hero-visual">
        <div class="xm-arch">${XM_BOW}<div class="xm-arch-inner" id="xmHeroPick"><img src="/img/emblem.png" alt="" class="placeholder-emblem"></div></div>
        <div class="xm-hero-cap" id="xmHeroCap"></div>
      </div>
    </section>`;
}
function fillXmasHero(perfumes) {
  const box = $('#xmHeroPick');
  if (!box) return;
  const withImg = perfumes.filter((p) => p.image && !p.sold_out);
  const chosen = perfumes.find((p) => p.image && String(p.id) === String(settingsCache?.xmas_hero || ''));
  const pick = chosen || withImg.find((p) => p.gift) || withImg.find((p) => p.bestseller) || [...withImg].sort((a, b) => (b.price || 0) - (a.price || 0))[0];
  if (!pick) return;
  box.innerHTML = `<img src="${esc(pick.image)}" alt="${esc(pick.name)}">`;
  $('#xmHeroCap').innerHTML = `<div class="b">${esc(niceBrand(pick.brand))}</div><div class="n">${esc(pick.name)}</div>`;
}

function xmasBanner() {
  if (!xmasActive()) return '';
  return `
    <section class="xmas-banner" aria-label="Navidad en Distinto SCZ">
      <div class="xm-hang">${xmasBauble('red', -14, 26)}${xmasBauble('gold', 9, 44)}${xmasBauble('ivory', -6, 18)}</div>
      <div class="xm-kicker">Navidad traviesa · Distinto SCZ</div>
      <h2 class="xm-title">${xmasFoilMarkup(xmasPhrase())}</h2>
      <div class="xm-divider" aria-hidden="true"></div>
      <p class="xm-sub">Perfumes originales para regalar (o para regalarte) · Envíos a toda Bolivia</p>
    </section>`;
}

// Luces en la cabecera y nieve suave (solo CSS con transform: no hace lenta la página).
function applyXmas() {
  const on = xmasActive();
  document.body.classList.toggle('xmas-mode', on);
  if (!ADMIN_APP) {
    try { localStorage.setItem('xmasLoader2', JSON.stringify({ on: settingsCache?.xmas !== '0' && settingsCache?.ny === '0', end: settingsCache?.xmas_end || '2027-01-06T23:59' })); } catch { /* sin almacenamiento */ }
    if (!on) $$('.load-orb').forEach((o) => o.classList.remove('xm-morph'));
  }
  // Color de la barra del celular (arriba) acorde al tema.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', on ? '#7d0a1b' : '#000000');
  $('#xmLights')?.remove();
  $('#xmSnow')?.remove();
  if (!on) return;
  const colors = ['lime', 'red', 'gold'];
  const bulbs = Array.from({ length: 22 }, (_, i) => `<i class="b-${colors[i % 3]}" style="--d:${((i * 0.37) % 2.4).toFixed(2)}s;--y:${(Math.sin(i * 1.3) * 3).toFixed(1)}px"></i>`).join('');
  $('#topbar')?.insertAdjacentHTML('beforeend', `<div class="xm-lights" id="xmLights" aria-hidden="true">${bulbs}</div>`);
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  // Nieve visible todo el tiempo: copos redondos de 3 tamaños (profundidad), cristales que giran y brillitos.
  const n = window.innerWidth < 720 ? 34 : 60;
  const rnd = (i, k) => { const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };
  const flakes = Array.from({ length: n }, (_, i) => {
    const r = rnd(i, 1);
    const kind = i % 7 === 0 ? 'crystal' : i % 5 === 0 ? 'gold' : r < 0.35 ? 'far' : r < 0.8 ? 'mid' : 'near';
    const size = { crystal: 14 + rnd(i, 2) * 8, gold: 4 + rnd(i, 2) * 2, far: 3 + rnd(i, 2) * 2, mid: 5 + rnd(i, 2) * 3, near: 8 + rnd(i, 2) * 4 }[kind];
    const dur = { crystal: 14, gold: 12, far: 16, mid: 11, near: 8 }[kind] + rnd(i, 3) * 6;
    return `<span class="${kind}" style="left:${(rnd(i, 4) * 100).toFixed(1)}%;width:${size.toFixed(1)}px;height:${size.toFixed(1)}px;--dur:${dur.toFixed(1)}s;--delay:-${(rnd(i, 5) * dur).toFixed(1)}s;--sway:${((rnd(i, 6) - 0.5) * 70).toFixed(0)}px;--spin:${rnd(i, 7) < 0.5 ? -1 : 1}"></span>`;
  }).join('');
  document.body.insertAdjacentHTML('beforeend', `<div class="xm-snow" id="xmSnow" aria-hidden="true">${flakes}</div>`);
}

// Panel (Resumen): prender / apagar el tema, fecha en que se apaga solo y frase del banner.
function xmasCard() {
  const on = settingsCache?.xmas !== '0';
  const live = xmasActive() || (ADMIN_APP && on && Date.now() < xmasEnd().getTime());
  const cur = settingsCache?.xmas_phrase ?? '0';
  const custom = !/^\d$/.test(cur);
  return `
    <form class="card xmas-card ${live ? 'is-on' : ''}" id="xmasForm">
      <div>
        <div class="eyebrow" style="margin:0">Tema de temporada</div>
        <h3 style="margin:0.3rem 0">🎄 Navidad ${live ? '· <span class="xm-on">Activo</span>' : on ? '· terminó' : '· apagado'}</h3>
        <p class="small muted" style="margin:0">Colores lima, rojo y dorado, luces, nieve suave, moño en las tarjetas y un banner arriba del catálogo. Se apaga solo en la fecha que elijas.</p>
      </div>
      <div class="bf-fields">
        <label class="checkbox"><input type="checkbox" name="xmas" ${on ? 'checked' : ''}> Tema de Navidad encendido</label>
        <div class="field" style="margin:0"><label for="xm-end">Se apaga solo el</label><input type="datetime-local" id="xm-end" name="xmas_end" value="${esc(settingsCache?.xmas_end || '2027-01-06T23:59')}"></div>
        <div class="field" style="margin:0"><label for="xm-ph">Frase del banner</label>
          <select id="xm-ph" name="xmas_phrase_sel">
            ${XMAS_PHRASES.map((p, i) => `<option value="${i}" ${!custom && String(i) === cur ? 'selected' : ''}>${esc(p.replace(/\*/g, ''))}</option>`).join('')}
            <option value="custom" ${custom ? 'selected' : ''}>Escribir otra frase…</option>
          </select></div>
        <div class="field" style="margin:0" id="xm-custom-box" ${custom ? '' : 'hidden'}><label for="xm-custom">Tu frase (pon entre *asteriscos* la palabra a resaltar)</label>
          <input id="xm-custom" name="xmas_custom" maxlength="90" value="${custom ? esc(cur) : ''}" placeholder="Ej: Este año regala *DISTINTO*"></div>
        <button class="btn solid" type="submit">Guardar</button>
      </div>
    </form>`;
}
function bindXmasCard(root) {
  const f = $('#xmasForm', root);
  if (!f) return;
  f.xmas_phrase_sel.addEventListener('change', () => { $('#xm-custom-box', f).hidden = f.xmas_phrase_sel.value !== 'custom'; });
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const phrase = f.xmas_phrase_sel.value === 'custom' ? f.xmas_custom.value.trim() : f.xmas_phrase_sel.value;
    if (!phrase) { toast('Escribe tu frase para el banner', true); return; }
    withBusy(e.submitter, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: { xmas: f.xmas.checked, xmas_end: f.xmas_end.value, xmas_phrase: phrase } })).settings;
      applyXmas();
      toast(f.xmas.checked ? 'Tema de Navidad guardado 🎄' : 'Tema de Navidad apagado');
      viewAdmin('resumen');
    });
  });
}


/* ---- Panel: actualizar precios de compra y venta desde un archivo ---- */
function priceImport() {
  const root = openModal(`
    <div class="eyebrow">Precios</div>
    <h3>Actualizar precios desde archivo</h3>
    <p class="small muted">Elige el archivo de precios (.json) que te preparamos. Vas a ver <strong>cada cambio</strong> antes de guardar.
      Solo cambia el <strong>precio de compra</strong> y el <strong>precio de venta</strong>: no toca el stock, las fotos ni los textos.</p>
    <label class="btn">Elegir archivo<input type="file" id="pi-file" accept=".json,application/json" hidden></label>
    <div id="pi-body" style="margin-top:1rem"></div>`);
  $('#pi-file', root).addEventListener('change', (e) => withBusy(null, async () => {
    const f = e.target.files[0];
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch { throw new Error('Ese archivo no es una lista de precios válida'); }
    const items = Array.isArray(data) ? data : data.items;
    const source = data.source || f.name;
    const box = $('#pi-body', root);
    const draw = async (mode) => {
      const { rows, skipped } = await api('/api/admin/prices/preview', { method: 'POST', body: { items, discount_mode: mode } });
      const up = rows.filter((r) => r.new_price > r.old_price).length;
      const down = rows.filter((r) => r.new_price < r.old_price).length;
      const disc = rows.filter((r) => r.old_discount > 0).length;
      box.innerHTML = `
        <div class="pi-sum">
          <div><strong>${rows.length}</strong><span>perfumes cambian</span></div>
          <div><strong>${up}</strong><span>suben de precio</span></div>
          <div><strong>${down}</strong><span>bajan de precio</span></div>
          <div><strong>${skipped.length}</strong><span>se saltan</span></div>
        </div>
        <div class="small muted" style="margin:0.4rem 0">Archivo: ${esc(source)}</div>
        ${disc ? `<div class="pi-disc"><span class="small"><strong>${disc}</strong> de estos perfumes tienen descuento (oferta) hoy:</span>
          <label class="checkbox"><input type="radio" name="pi-mode" value="keep" ${mode === 'keep' ? 'checked' : ''}> Dejar el mismo descuento en Bs</label>
          <label class="checkbox"><input type="radio" name="pi-mode" value="remove" ${mode === 'remove' ? 'checked' : ''}> Quitar los descuentos</label></div>` : ''}
        <div class="table-wrap pi-table"><table class="stack">
          <thead><tr><th>Perfume</th><th class="num">Compra</th><th class="num">Venta (página)</th><th class="num">Descuento</th></tr></thead>
          <tbody>${rows.map((r) => `<tr>
            <td class="cell-title"><strong>${esc(r.name)}</strong><div class="small muted">${esc(r.brand || '')}${r.size_ml ? ` · ${r.size_ml} ml` : ''}</div>${r.note ? `<div class="small" style="color:var(--warn)">${esc(r.note)}</div>` : ''}</td>
            <td class="num" data-label="Compra">${r.old_cost == null ? '—' : money(r.old_cost)} → <strong>${r.new_cost == null ? '—' : money(r.new_cost)}</strong></td>
            <td class="num" data-label="Venta">${money(r.old_price)} → <strong class="${r.new_price < r.old_price ? 'pi-down' : r.new_price > r.old_price ? 'pi-up' : ''}">${money(r.new_price)}</strong></td>
            <td class="num" data-label="Descuento">${r.old_discount || r.new_discount ? `${money(r.old_discount)} → <strong>${money(r.new_discount)}</strong>` : '—'}</td>
          </tr>`).join('')}</tbody></table></div>
        ${skipped.length ? `<details class="small"><summary>${skipped.length} líneas que se saltan</summary><ul>${skipped.map((s) => `<li>${esc(s.name)}: ${esc(s.reason)}</li>`).join('')}</ul></details>` : ''}
        <div class="btn-row" style="margin-top:1rem">
          <button class="btn solid" id="pi-apply" ${rows.length ? '' : 'disabled'}>Confirmar y guardar ${rows.length} cambios</button>
          <button class="btn ghost" id="pi-cancel">Cancelar</button>
        </div>`;
      $$('input[name="pi-mode"]', box).forEach((r) => r.addEventListener('change', () => withBusy(null, () => draw(r.value))));
      $('#pi-cancel', box).addEventListener('click', closeModal);
      $('#pi-apply', box)?.addEventListener('click', () => confirmWithPassword({
        title: `Guardar ${rows.length} precios nuevos`,
        message: `Se actualizan el precio de compra y el de venta de ${rows.length} perfumes${mode === 'remove' ? ' y se quitan sus descuentos' : ''}. Queda anotado en el registro de movimientos.`,
        button: 'Guardar precios',
        action: async (password) => {
          const res = await api('/api/admin/prices/apply', { method: 'POST', body: { items, discount_mode: mode, password, source } });
          closeModal();
          toast(`Listo: ${res.updated} precios actualizados`);
          reloadCatalog();
        },
      }));
    };
    await draw('keep');
  }));
}

function viewComingSoon() {
  const wa = settingsCache?.whatsapp ? waLink(settingsCache.whatsapp, 'Hola Distinto SCZ, quiero saber cuándo abren la tienda.') : '';
  app.innerHTML = `
    <section class="soon">
      <div class="hero-visual soon-visual" aria-hidden="true">
        <div class="ring"></div><div class="ring dashed"></div><div class="ring pulse"></div><div class="ring pulse two"></div><div class="orbit"></div>
        <img src="/img/emblem.png" alt="">
      </div>
      <div class="eyebrow">Muy pronto</div>
      <h1 class="hero-name">DISTINTO SCZ</h1>
      <div class="hero-tag"><span class="typed" id="typed"></span></div>
      <p class="muted">Estamos preparando una nueva experiencia en fragancias originales.<br>Muy pronto podrás hacer tus pedidos aquí.</p>
      ${wa ? `<a class="btn solid" href="${esc(wa)}" target="_blank" rel="noopener">Escríbenos por WhatsApp</a>` : ''}
      <a class="soon-login" href="#/login">Acceso</a>
    </section>`;
  typeWriter($('#typed'), 'Tu fragancia, tu sello', 600);
}


/* =================================================================
   Año Nuevo (reemplaza a la Navidad) y preventa con precios ocultos
   ================================================================= */
const NY_PHRASE = 'Empieza tu *2027* de la mejor manera';
function nyEnd() { return new Date(`${settingsCache?.ny_end || '2027-01-31T23:59'}:00-04:00`); }
function nyOn() { return settingsCache?.ny !== '0' && Date.now() < nyEnd().getTime(); }
function nyActive() { return !ADMIN_APP && nyOn(); }
// En el panel: ¿todavía corre la Navidad? (solo si se apagó el Año Nuevo).
function xmasOnAdmin() { return settingsCache?.xmas !== '0' && settingsCache?.ny === '0' && Date.now() < xmasEnd().getTime(); }
// Lo que va entre *asteriscos* sale en dorado brillante.
const nyMarkup = (t) => String(t || NY_PHRASE).split('*').map((part, i) => (!part ? '' : i % 2 ? `<em class="ny-hl">${esc(part)}</em>` : esc(part))).join('');

function presaleDate() { return new Date(`${settingsCache?.presale_date || '2027-01-05T00:00'}:00-04:00`); }
function presaleLocked() { return settingsCache?.presale_on !== '0' && Date.now() < presaleDate().getTime(); }
const presaleDay = () => presaleDate().toLocaleDateString('es-BO', { day: 'numeric', month: 'long', timeZone: 'America/La_Paz' });
// "martes 5 de enero" (y la hora solo si no es a medianoche).
function presaleWhen() {
  const d = presaleDate();
  const day = d.toLocaleDateString('es-BO', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/La_Paz' }).replace(',', '');
  const hm = d.toLocaleTimeString('es-BO', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/La_Paz' });
  return hm === '00:00' ? day : `${day} a las ${hm}`;
}
const presalePriceHtml = () => `<div class="product-price presale-price"><span class="pp-lock">🔒</span> Precio el ${esc(presaleDay())}</div>`;
function presaleHelp() {
  if (settingsCache?.presale_on === '0') return 'La preventa está apagada (Resumen → Año nuevo y preventa). Estos perfumes se ven como cualquier otro.';
  return presaleLocked()
    ? `Salen arriba en el inicio con el contador. <strong>El precio no se muestra ni se puede pedir hasta el ${esc(presaleWhen())}</strong>; mientras tanto, el botón es «Apartar por WhatsApp». Puedes cargarlos con precio 0 y poner el precio real antes de esa fecha. Se pueden pedir aunque no tengan stock.`
    : 'Los precios ya se revelaron: estos perfumes se venden con su precio y se pueden pedir aunque no tengan stock. Quítalos de aquí cuando termine la preventa.';
}

// Portada de Año Nuevo: frase grande en dorado y un "2027" con fuegos artificiales.
function nyHero() {
  const pre = settingsCache?.presale_on !== '0';
  const burst = (x, y, d, s) => `<span class="ny-burst" style="--x:${x}%;--y:${y}%;--d:${d}s;--s:${s}">${'<i></i>'.repeat(12)}</span>`;
  return `
    <section class="ny-hero">
      <div class="ny-copy">
        <div class="ny-kicker">Año nuevo · Distinto SCZ</div>
        <h1 class="ny-title">${nyMarkup(settingsCache?.ny_phrase || NY_PHRASE)}</h1>
        <p>Estrena el año con un perfume original. Envíos a toda Bolivia.</p>
        <div class="hero-actions">
          ${pre ? '<a class="btn solid" href="#/catalogo?preventa">Ver la preventa</a>' : '<a class="btn solid" href="#/catalogo">Ver el catálogo</a>'}
          <a class="btn" href="#/catalogo">Todo el catálogo</a>
        </div>
      </div>
      <div class="ny-visual" aria-hidden="true">
        ${burst(18, 22, 0, 1)}${burst(80, 16, 1.3, 0.8)}${burst(70, 74, 2.4, 0.9)}${burst(26, 78, 3.4, 0.7)}
        <div class="ny-ring"></div>
        <div class="ny-year"><span>20</span><span>27</span></div>
        <div class="ny-cap">Feliz año nuevo</div>
      </div>
    </section>`;
}

// Franja de Año Nuevo arriba del catálogo.
function nyBanner() {
  if (!nyActive()) return '';
  return `
    <section class="ny-banner" aria-label="Año nuevo en Distinto SCZ">
      <div class="ny-kicker">Año nuevo · Distinto SCZ</div>
      <h2 class="ny-banner-title">${nyMarkup(settingsCache?.ny_phrase || NY_PHRASE)}</h2>
    </section>`;
}

// Destellos dorados que caen (solo transform: no hace lenta la página).
function applyNy() {
  const on = nyActive();
  document.body.classList.toggle('ny-mode', on);
  $('#nySparkle')?.remove();
  if (!on || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const n = window.innerWidth < 720 ? 16 : 30;
  const rnd = (i, k) => { const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };
  const bits = Array.from({ length: n }, (_, i) => {
    const kind = i % 4 === 0 ? 'star' : i % 3 === 0 ? 'dot' : 'flake';
    const dur = 10 + rnd(i, 3) * 9;
    return `<span class="${kind}" style="left:${(rnd(i, 4) * 100).toFixed(1)}%;--dur:${dur.toFixed(1)}s;--delay:-${(rnd(i, 5) * dur).toFixed(1)}s;--sway:${((rnd(i, 6) - 0.5) * 60).toFixed(0)}px;--rot:${(rnd(i, 7) * 720 - 360).toFixed(0)}deg"></span>`;
  }).join('');
  document.body.insertAdjacentHTML('beforeend', `<div class="ny-sparkle" id="nySparkle" aria-hidden="true">${bits}</div>`);
}

// Sección "Preventa" arriba del inicio, con la cuenta regresiva hasta que se revelan los precios.
function fillPresale(perfumes, { mode, countdown }) {
  const box = $('#homePresale');
  if (!box) return;
  const list = perfumes.filter((p) => p.presale);
  if (!list.length) { box.innerHTML = ''; return; }
  const locked = list.some((p) => p.locked);
  box.innerHTML = `
    <section class="section presale-section ${locked ? 'is-locked' : 'is-open'}" id="presale">
      <div class="presale-head">
        <div class="eyebrow">⏳ Preventa exclusiva</div>
        <h2>${locked ? 'Perfumes exclusivos que llegan este 2027' : '¡Ya están los precios de la preventa!'}</h2>
        <p class="muted">${locked
          ? `Los precios se revelan el <strong>${esc(presaleWhen())}</strong>. Mira los perfumes y escríbenos para apartar el tuyo.`
          : 'Pide el tuyo antes de que se acaben.'}</p>
        ${locked && countdown ? countdownHTML(presaleDate(), 'Los precios se revelan en') : ''}
      </div>
      <div class="grid best-grid">${list.map((p) => productCard(p, { mode })).join('')}</div>
      <div class="center" style="margin-top:1.2rem"><a class="btn" href="#/catalogo?preventa">Ver toda la preventa</a></div>
    </section>`;
  // Al llegar a cero se vuelve a cargar el inicio, ya con los precios.
  if (locked && countdown) startCountdown('¡Ya se revelaron los precios!', () => setTimeout(() => { if (location.hash === '' || location.hash === '#/' || location.hash === '#') router(); }, 2500));
}

// Panel (Resumen): tema de Año Nuevo y preventa.
function nyCard() {
  const on = settingsCache?.ny !== '0';
  const live = on && Date.now() < nyEnd().getTime();
  const preOn = settingsCache?.presale_on !== '0';
  return `
    <form class="card xmas-card ny-card ${live ? 'is-on' : ''}" id="nyForm">
      <div>
        <div class="eyebrow" style="margin:0">Tema de temporada</div>
        <h3 style="margin:0.3rem 0">🥂 Año nuevo ${live ? '· <span class="xm-on">Activo</span>' : on ? '· terminó' : '· apagado'}</h3>
        <p class="small muted" style="margin:0">Negro y dorado, destellos y la frase grande en el inicio. Mientras está encendido, el tema de Navidad no se muestra.</p>
        <h3 style="margin:1.1rem 0 0.3rem">⏳ Preventa ${preOn ? (presaleLocked() ? '· <span class="xm-on">Precios ocultos</span>' : '· precios visibles') : '· apagada'}</h3>
        <p class="small muted" style="margin:0">Los perfumes de la preventa se eligen en Catálogo → «Lo nuevo y preventa». Su precio se ve recién en la fecha que pongas aquí.</p>
      </div>
      <div class="bf-fields">
        <label class="checkbox"><input type="checkbox" name="ny" ${on ? 'checked' : ''}> Tema de Año nuevo encendido</label>
        <div class="field" style="margin:0"><label for="ny-end">Se apaga solo el</label><input type="datetime-local" id="ny-end" name="ny_end" value="${esc(settingsCache?.ny_end || '2027-01-31T23:59')}"></div>
        <div class="field" style="margin:0"><label for="ny-ph">Frase (pon entre *asteriscos* lo que sale en dorado)</label>
          <input id="ny-ph" name="ny_phrase" maxlength="90" value="${esc(settingsCache?.ny_phrase || NY_PHRASE)}"></div>
        <label class="checkbox"><input type="checkbox" name="presale_on" ${preOn ? 'checked' : ''}> Preventa encendida</label>
        <div class="field" style="margin:0"><label for="pre-date">Se revelan los precios el</label><input type="datetime-local" id="pre-date" name="presale_date" value="${esc(settingsCache?.presale_date || '2027-01-05T00:00')}"></div>
        <button class="btn solid" type="submit">Guardar</button>
      </div>
    </form>`;
}
function bindNyCard(root) {
  const f = $('#nyForm', root);
  if (!f) return;
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const phrase = f.ny_phrase.value.trim();
    if (!phrase) { toast('Escribe la frase de Año nuevo', true); return; }
    withBusy(e.submitter, async () => {
      settingsCache = (await api('/api/admin/settings', { method: 'PUT', body: {
        ny: f.ny.checked, ny_end: f.ny_end.value, ny_phrase: phrase, presale_on: f.presale_on.checked, presale_date: f.presale_date.value,
      } })).settings;
      applyXmas();
      applyNy();
      toast('Guardado 🥂');
      viewAdmin('resumen');
    });
  });
}
