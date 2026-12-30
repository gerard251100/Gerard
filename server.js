'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db, transaction } = require('./src/db');
const { hashPassword, verifyPassword, newToken } = require('./src/security');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const { UPLOAD_DIR, STORE_DIR } = require('./src/paths');
const { sendMail, sendViaScript } = require('./src/mail');
const { orderEmail } = require('./src/order-email');
const SESSION_DAYS = 7;
const MAX_BODY = 6 * 1024 * 1024;

const ORDER_STATUSES = ['pendiente', 'confirmado', 'preparando', 'enviado', 'entregado', 'cancelado'];
const VENDOR_STATUSES = ['pending', 'approved', 'rejected'];
const PAYMENT_STATUSES = ['pendiente', 'pagado'];


/* ---------------------------------------------------------------- helpers */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'El archivo o la solicitud es demasiado grande'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function text(value, max = 500) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Los montos deben ser números positivos');
  return Math.round(n * 100) / 100;
}

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, phone: u.phone, city: u.city, role: u.role, status: u.status };
}

/* ------------------------------------------------------------------ auth */

function getUser(req) {
  const token = parseCookies(req).session;
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > datetime('now')`
    )
    .get(token);
  return row || null;
}

function requireUser(ctx) {
  if (!ctx.user) throw new HttpError(401, 'Debes iniciar sesión');
  return ctx.user;
}

function requireAdmin(ctx) {
  const user = requireUser(ctx);
  if (user.role !== 'admin') throw new HttpError(403, 'Solo el administrador puede hacer esto');
  return user;
}

// Acciones delicadas (borrar ventas, devoluciones): piden otra vez la contraseña del administrador.
function requireAdminPassword(ctx) {
  const admin = requireAdmin(ctx);
  const key = `admin-confirm:${admin.id}`;
  if (tooMany(key, 10, 15 * MINUTE)) throw new HttpError(429, 'Demasiados intentos. Espera 15 minutos.');
  if (!verifyPassword(String(ctx.body.password || ''), admin.password_hash)) {
    countHit(key, 15 * MINUTE);
    throw new HttpError(403, 'Contraseña de administrador incorrecta');
  }
  return admin;
}

function requireMember(ctx) {
  const user = requireUser(ctx);
  if (user.role === 'admin') return user;
  if (user.status !== 'approved') throw new HttpError(403, 'Tu cuenta de vendedor aún no está aprobada');
  return user;
}

function requireVendor(ctx) {
  const user = requireMember(ctx);
  if (user.role !== 'vendor') throw new HttpError(403, 'Solo los vendedores pueden hacer pedidos');
  return user;
}

function isHttps(req) {
  return Boolean(req.socket.encrypted) || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function sessionCookie(token, maxAge, req) {
  return `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${req && isHttps(req) ? '; Secure' : ''}`;
}

// ---- Límite de intentos (contra adivinar contraseñas y contra spam)

// IP del visitante. Detrás del proxy de Railway, la última dirección de X-Forwarded-For
// la agrega el propio proxy y no la puede falsificar el visitante.
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return fwd.length ? fwd[fwd.length - 1] : req.socket.remoteAddress || '?';
}

const hits = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.reset <= now) return false;
  return entry.count >= max;
}
function countHit(key, windowMs) {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || entry.reset <= now) hits.set(key, { count: 1, reset: now + windowMs });
  else entry.count += 1;
}
// Uso en un solo paso: cuenta el intento y corta si se pasó del límite.
function limit(key, max, windowMs, message) {
  if (tooMany(key, max, windowMs)) throw new HttpError(429, message);
  countHit(key, windowMs);
}
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of hits) if (entry.reset <= now) hits.delete(key);
}, 10 * 60 * 1000).unref();

const MINUTE = 60 * 1000;

/* ---------------------------------------------------------------- router */

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const regex = new RegExp(
    '^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$'
  );
  routes.push({ method, regex, keys, handler });
}

/* ------------------------------------------------------------- endpoints */

// ---- Cuentas

// Modo "Próximamente": la tienda aún no abrió al público (el administrador puede seguir probando).
function closedToPublic(ctx) {
  return getSettings().coming_soon === '1' && !(ctx.user && ctx.user.role === 'admin');
}

// La tienda ya no tiene vendedores: no se aceptan registros nuevos.
route('POST', '/api/register', async () => {
  throw new HttpError(410, 'Ya no aceptamos registros de vendedores. Puedes comprar directamente en la tienda.');
});

route('POST', '/api/login', async (ctx) => {
  const email = text(ctx.body.email, 150).toLowerCase();
  const ipKey = `login-ip:${clientIp(ctx.req)}`;
  const emailKey = `login-email:${email}`;
  // Máximo 10 intentos fallidos por conexión y 30 por cuenta cada 15 minutos.
  if (tooMany(ipKey, 10, 15 * MINUTE) || tooMany(emailKey, 30, 15 * MINUTE)) {
    throw new HttpError(429, 'Demasiados intentos fallidos. Espera 15 minutos y vuelve a intentar.');
  }
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(String(ctx.body.password || ''), user.password_hash)) {
    countHit(ipKey, 15 * MINUTE);
    countHit(emailKey, 15 * MINUTE);
    throw new HttpError(401, 'Correo o contraseña incorrectos');
  }
  if (user.role === 'vendor' && user.status === 'pending') {
    throw new HttpError(403, 'Tu solicitud de vendedor está pendiente de aprobación');
  }
  if (user.role === 'vendor' && user.status === 'rejected') {
    throw new HttpError(403, 'Tu solicitud de vendedor fue rechazada');
  }
  const token = newToken();
  db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', ?))`).run(
    token,
    user.id,
    `+${SESSION_DAYS} days`
  );
  db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run();
  ctx.setHeader('Set-Cookie', sessionCookie(token, SESSION_DAYS * 86400, ctx.req));
  return { user: publicUser(user) };
});

route('POST', '/api/logout', async (ctx) => {
  const token = parseCookies(ctx.req).session;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  ctx.setHeader('Set-Cookie', sessionCookie('', 0, ctx.req));
  return { ok: true };
});

route('GET', '/api/me', async (ctx) => ({ user: ctx.user ? publicUser(ctx.user) : null }));

// Cambiar contraseña: cierra la sesión en los demás dispositivos.
route('POST', '/api/me/password', async (ctx) => {
  const user = requireUser(ctx);
  const current = String(ctx.body.current || '');
  const next = String(ctx.body.next || '');
  if (!verifyPassword(current, user.password_hash)) throw new HttpError(400, 'La contraseña actual no es correcta');
  if (next.length < 6) throw new HttpError(400, 'La nueva contraseña debe tener al menos 6 caracteres');
  const token = parseCookies(ctx.req).session;
  transaction(() => {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(user.id, token || '');
  });
  return { ok: true };
});

// Cambiar usuario (correo) y/o contraseña y cerrar la sesión en TODOS los dispositivos (también en este).
route('POST', '/api/me/credentials', async (ctx) => {
  const user = requireUser(ctx);
  const b = ctx.body;
  if (!verifyPassword(String(b.current || ''), user.password_hash)) throw new HttpError(400, 'La contraseña actual no es correcta');
  const email = text(b.email, 150).toLowerCase() || user.email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'El usuario debe ser un correo válido (ej: nombre@gmail.com)');
  if (email !== user.email && db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, user.id)) {
    throw new HttpError(409, 'Ya existe otra cuenta con ese correo');
  }
  const next = String(b.next || '');
  if (next) {
    if (next.length < 8) throw new HttpError(400, 'La nueva contraseña debe tener al menos 8 caracteres');
    if (next !== String(b.confirm || '')) throw new HttpError(400, 'Las dos contraseñas nuevas no coinciden');
  }
  if (email === user.email && !next) throw new HttpError(400, 'Escribe un usuario nuevo o una contraseña nueva');
  transaction(() => {
    db.prepare('UPDATE users SET email = ?, password_hash = ? WHERE id = ?').run(email, next ? hashPassword(next) : user.password_hash, user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  });
  ctx.setHeader('Set-Cookie', sessionCookie('', 0, ctx.req));
  return { ok: true, email };
});

// Cerrar la sesión en todos los dispositivos.
route('POST', '/api/me/logout-all', async (ctx) => {
  const user = requireUser(ctx);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  ctx.setHeader('Set-Cookie', sessionCookie('', 0, ctx.req));
  return { ok: true };
});

// ---- Catálogo

// Precio final con el descuento en Bs del perfume.
function finalPrice(p) {
  const off = Math.min(Number(p.suggested_price) || 0, Math.max(0, Number(p.discount_bs) || 0));
  return Math.round((p.suggested_price - off) * 100) / 100;
}
// Presentaciones de decant activas de un perfume: [{ ml, price }] (vacío si no vende decants).
function decantSizes(p) {
  if (!p || !p.decants_on) return [];
  try {
    const list = JSON.parse(p.decants || '[]');
    return Array.isArray(list) ? list.filter((d) => d.ml > 0 && d.price > 0) : [];
  } catch { return []; }
}
// Valida las presentaciones que manda el administrador.
function decantsValue(value) {
  let list = value;
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]'); } catch { list = []; } }
  if (!Array.isArray(list)) list = [];
  const seen = new Set();
  const out = [];
  for (const d of list.slice(0, 8)) {
    // Filas sin precio se ignoran (el formulario trae filas de 5 y 10 ml ya puestas).
    if (d?.price === '' || d?.price == null || !(Number(d.price) > 0)) continue;
    const ml = Math.round(Number(d.ml) * 10) / 10;
    const price = money(d.price);
    if (!(ml > 0 && ml <= 200)) throw new HttpError(400, 'Cada decant necesita sus ml (por ejemplo 5 o 10)');
    if (!(price > 0)) throw new HttpError(400, `Pon el precio del decant de ${ml} ml`);
    if (seen.has(ml)) throw new HttpError(400, `El decant de ${ml} ml está repetido`);
    seen.add(ml);
    out.push({ ml, price });
  }
  return out.sort((a, b) => a.ml - b.ml);
}

// Porcentaje que representa el descuento (para la etiqueta del catálogo).
function discountPct(p) {
  const off = Number(p.discount_bs) || 0;
  if (off <= 0 || !(p.suggested_price > 0)) return 0;
  return Math.max(1, Math.round((off / p.suggested_price) * 100));
}

// El stock exacto solo lo ve el administrador; al público solo se le dice si está agotado.
const PUBLIC_FIELDS = `id, name, brand, category, size_ml, description, image, bestseller, decants_on, decants,
  CASE availability WHEN 'soldout' THEN 1 WHEN 'available' THEN 0 ELSE (stock IS NOT NULL AND stock <= 0) END AS sold_out`;
const AVAILABILITY = ['auto', 'available', 'soldout'];

// ¿Hay unidades para vender? "Disponible" permite pedir aunque falte stock; "Agotado" nunca.
function canSell(p, qty) {
  if (p.availability === 'soldout') return false;
  if (p.availability === 'available') return true;
  if (p.id && presaleState().ids.has(p.id)) return true; // preventa: se pide aunque todavía no llegó
  return p.stock == null || p.stock >= qty;
}

// Vitrinas del inicio: "Lo nuevo" (lo último que llegó, el más reciente primero) y
// "El mejor regalo" (Navidad). Se guardan como listas de ids en ajustes, sin tocar la tabla de perfumes.
const SHOWCASES = { new: 'showcase_new', gift: 'showcase_gift', presale: 'showcase_presale' };
function showcaseIds(list) {
  try {
    const a = JSON.parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(SHOWCASES[list])?.value || '[]');
    return Array.isArray(a) ? a.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  } catch { return []; }
}
function showcaseFlags() {
  const news = showcaseIds('new');
  const gifts = new Set(showcaseIds('gift'));
  const pre = new Set(showcaseIds('presale'));
  return (p) => ({ new_rank: news.indexOf(p.id) + 1, gift: gifts.has(p.id) ? 1 : 0, presale: pre.has(p.id) ? 1 : 0 });
}

// Preventa: los perfumes elegidos se ven en la tienda, pero su precio no sale del servidor
// (ni se pueden pedir) hasta la fecha de revelación (hora de Bolivia). Después se venden aunque falte stock.
function presaleState() {
  const s = getSettings();
  const on = s.presale_on !== '0';
  const revealAt = new Date(`${s.presale_date}:00-04:00`).getTime();
  return { on, locked: on && Date.now() < revealAt, ids: on ? new Set(showcaseIds('presale')) : new Set() };
}
function presaleLockedId(id) {
  const ps = presaleState();
  return ps.locked && ps.ids.has(Number(id));
}
const PRESALE_LOCKED_MSG = 'Los precios de la preventa todavía no se revelan. Escríbenos por WhatsApp para apartar el tuyo.';

route('GET', '/api/catalog', async () => {
  const flags = showcaseFlags();
  const ps = presaleState();
  return {
  combos: publicCombos(),
  presale_locked: ps.locked,
  perfumes: db
    .prepare(`SELECT ${PUBLIC_FIELDS}, suggested_price, discount_bs, availability AS av FROM perfumes WHERE active = 1 ORDER BY brand, name`)
    .all()
    .map(({ suggested_price, discount_bs, decants_on, decants, av, ...p }) => {
      const out = {
        ...p,
        decants: decantSizes({ decants_on, decants }),
        price: finalPrice({ suggested_price, discount_bs }),
        list_price: suggested_price,
        discount_bs: discount_bs > 0 ? discount_bs : 0,
        discount_pct: discountPct({ suggested_price, discount_bs }),
        ...flags(p),
        presale: 0,
      };
      if (!ps.ids.has(p.id)) return out;
      out.presale = 1;
      out.sold_out = av === 'soldout' ? 1 : 0; // en preventa no se agota por falta de stock
      if (!ps.locked) return out;
      // Antes de la fecha: el precio no se envía.
      return { ...out, locked: 1, price: null, list_price: null, discount_bs: 0, discount_pct: 0, decants: [] };
    }),
  };
});

// ¿Hay unidades suficientes para esta cantidad? (sin revelar cuántas quedan)
route('POST', '/api/catalog/check', async (ctx) => {
  const id = Number(ctx.body.perfume_id);
  const qty = Math.floor(Number(ctx.body.quantity));
  const p = db.prepare('SELECT id, name, stock, availability, decants_on, decants FROM perfumes WHERE id = ? AND active = 1').get(id);
  if (!p) return { ok: false, message: 'Este perfume ya no está disponible' };
  if (!Number.isFinite(qty) || qty < 1) return { ok: false, message: 'Cantidad inválida' };
  if (presaleLockedId(id)) return { ok: false, message: PRESALE_LOCKED_MSG };
  // Los decants no usan el stock de frascos sellados: basta con que esa presentación esté activa.
  if (ctx.body.decant_ml) {
    return decantSizes(p).some((d) => d.ml === Number(ctx.body.decant_ml))
      ? { ok: true } : { ok: false, message: `El decant de ${p.name} ya no está disponible` };
  }
  if (!canSell(p, qty)) return { ok: false, message: noStock(p.name) };
  return { ok: true };
});

route('GET', '/api/vendor/perfumes', async (ctx) => {
  requireMember(ctx);
  return {
    perfumes: db
      .prepare(`SELECT ${PUBLIC_FIELDS}, suggested_price, commission FROM perfumes WHERE active = 1 ORDER BY brand, name`)
      .all(),
  };
});

// ---- Pedidos

function loadOrder(id) {
  const order = db
    .prepare(
      `SELECT o.*, COALESCE(u.name, o.legacy_vendor) AS vendor_name, u.email AS vendor_email, u.phone AS vendor_phone
       FROM orders o LEFT JOIN users u ON u.id = o.vendor_id WHERE o.id = ?`
    )
    .get(id);
  if (!order) return null;
  order.items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
  order.history = db.prepare('SELECT * FROM order_history WHERE order_id = ? ORDER BY id').all(id);
  return order;
}

// ---- Inventario
// Al crear un pedido se descuentan las unidades; si se cancela (o se elimina sin entregar) vuelven al stock.
const noStock = (name) => `Ya no quedan existencias de ${name}`;

// ---- Lotes (costo real de cada unidad vendida)

// Saca 'qty' unidades de los lotes del perfume (primero los más antiguos) y devuelve el costo promedio por unidad.
function consumeLots(perfumeId, qty, source, sourceId) {
  if (!perfumeId || qty <= 0) return null;
  const p = db.prepare('SELECT cost FROM perfumes WHERE id = ?').get(perfumeId);
  const lots = db.prepare('SELECT id, remaining, unit_cost FROM purchases WHERE perfume_id = ? AND remaining > 0 ORDER BY purchased_at, id').all(perfumeId);
  const ins = db.prepare('INSERT INTO lot_allocations (source, source_id, purchase_id, qty, unit_cost) VALUES (?, ?, ?, ?, ?)');
  const use = db.prepare('UPDATE purchases SET remaining = remaining - ? WHERE id = ?');
  let left = qty;
  for (const lot of lots) {
    if (!left) break;
    const take = Math.min(left, lot.remaining);
    use.run(take, lot.id);
    ins.run(source, sourceId, lot.id, take, lot.unit_cost);
    left -= take;
  }
  // Unidades sin compra registrada: se costean con el precio de compra del perfume.
  if (left) ins.run(source, sourceId, null, left, p?.cost ?? null);
  return allocCost(source, sourceId);
}

// Costo promedio por unidad de lo que quedó asignado a una venta (null si no se conoce).
function allocCost(source, sourceId) {
  const rows = db.prepare('SELECT qty, unit_cost FROM lot_allocations WHERE source = ? AND source_id = ?').all(source, sourceId);
  const qty = rows.reduce((n, r) => n + r.qty, 0);
  if (!qty || rows.some((r) => r.unit_cost == null)) return null;
  return Math.round((rows.reduce((n, r) => n + r.qty * r.unit_cost, 0) / qty) * 100) / 100;
}

// Costo total exacto de lo asignado (sin redondear el promedio por unidad); null si no se conoce.
function allocTotal(source, sourceId) {
  const rows = db.prepare('SELECT qty, unit_cost FROM lot_allocations WHERE source = ? AND source_id = ?').all(source, sourceId);
  if (!rows.length || rows.some((r) => r.unit_cost == null)) return null;
  return round2(rows.reduce((n, r) => n + r.qty * r.unit_cost, 0));
}

// Devuelve unidades a sus lotes de origen (todas si qty es null).
function releaseLots(source, sourceId, qty = null) {
  let left = qty == null ? Infinity : qty;
  const rows = db.prepare('SELECT * FROM lot_allocations WHERE source = ? AND source_id = ? ORDER BY id DESC').all(source, sourceId);
  for (const a of rows) {
    if (left <= 0) break;
    const give = Math.min(left, a.qty);
    if (a.purchase_id) db.prepare('UPDATE purchases SET remaining = remaining + ? WHERE id = ?').run(give, a.purchase_id);
    if (give === a.qty) db.prepare('DELETE FROM lot_allocations WHERE id = ?').run(a.id);
    else db.prepare('UPDATE lot_allocations SET qty = qty - ? WHERE id = ?').run(give, a.id);
    left -= give;
  }
}

function takeStock(orderId) {
  // Solo los frascos sellados descuentan stock (los decants salen de un frasco abierto).
  const items = db.prepare('SELECT perfume_id, perfume_name, SUM(quantity) AS qty FROM order_items WHERE order_id = ? AND decant_ml IS NULL GROUP BY perfume_id').all(orderId);
  const getStock = db.prepare('SELECT stock, availability FROM perfumes WHERE id = ?');
  const take = db.prepare('UPDATE perfumes SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL');
  for (const it of items) {
    const row = it.perfume_id && getStock.get(it.perfume_id);
    if (!row || row.stock == null) continue;
    // "Disponible" (por llegar): se descuenta igual y el stock puede quedar en negativo hasta que llegue la mercadería.
    if (row.availability !== 'available' && row.stock < it.qty) {
      throw new HttpError(409, noStock(it.perfume_name));
    }
    take.run(it.qty, it.perfume_id);
  }
  // Costo real de cada línea según los lotes de compra.
  const setCost = db.prepare('UPDATE order_items SET unit_cost = ? WHERE id = ?');
  for (const it of db.prepare('SELECT id, perfume_id, quantity, unit_cost FROM order_items WHERE order_id = ? AND decant_ml IS NULL').all(orderId)) {
    const cost = consumeLots(it.perfume_id, it.quantity, 'item', it.id);
    if (cost != null) setCost.run(cost, it.id);
  }
  db.prepare('UPDATE orders SET stock_taken = 1 WHERE id = ?').run(orderId);
}

function returnStock(orderId) {
  const order = db.prepare('SELECT stock_taken FROM orders WHERE id = ?').get(orderId);
  if (!order || !order.stock_taken) return;
  const items = db.prepare('SELECT perfume_id, SUM(quantity) AS qty FROM order_items WHERE order_id = ? AND decant_ml IS NULL GROUP BY perfume_id').all(orderId);
  const give = db.prepare('UPDATE perfumes SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
  for (const it of items) if (it.perfume_id) give.run(it.qty, it.perfume_id);
  for (const it of db.prepare('SELECT id FROM order_items WHERE order_id = ?').all(orderId)) releaseLots('item', it.id);
  db.prepare('UPDATE orders SET stock_taken = 0 WHERE id = ?').run(orderId);
}

// Forma de entrega: recojo en tienda, envío a domicilio (Santa Cruz) o envío a otra ciudad.
const DELIVERY_METHODS = ['recojo', 'domicilio', 'envio'];
function readDelivery(b) {
  const method = DELIVERY_METHODS.includes(b.delivery_method) ? b.delivery_method : null;
  if (!method) throw new HttpError(400, 'Elige cómo quieres recibir el pedido');
  const d = { method, city: null, address: null, recipientName: null, recipientCi: null, recipientPhone: null };
  if (method === 'domicilio') {
    d.city = 'Santa Cruz';
    d.address = text(b.client_address, 250);
    if (!d.address) throw new HttpError(400, 'Escribe la dirección de entrega');
  } else if (method === 'envio') {
    d.city = text(b.delivery_city, 80);
    d.recipientName = text(b.recipient_name, 120);
    d.recipientCi = text(b.recipient_ci, 30);
    d.recipientPhone = text(b.recipient_phone, 40);
    d.address = text(b.client_address, 250);
    if (!d.city) throw new HttpError(400, 'Escribe la ciudad de destino');
    if (!d.recipientName || !d.recipientCi || !d.recipientPhone) {
      throw new HttpError(400, 'Completa el nombre, CI y celular de quien recibe el envío');
    }
    if (!d.address) throw new HttpError(400, 'Escribe la dirección o agencia de destino');
  }
  return d;
}

// Crea un pedido. vendor = null para los pedidos directos de clientes (sin comisión).
function createOrder(b, vendor) {
  const clientName = text(b.client_name, 120);
  if (!clientName) throw new HttpError(400, vendor ? 'El nombre del cliente es obligatorio' : 'Escribe tu nombre');
  const phone = text(b.client_phone, 40);
  if (!vendor && !phone) throw new HttpError(400, 'Escribe tu número de celular para coordinar la entrega');
  const email = text(b.client_email, 150).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'El correo electrónico no es válido');
  const delivery = readDelivery(b);
  if (!Array.isArray(b.items) || !b.items.length) throw new HttpError(400, 'El carrito está vacío');
  if (b.items.length > 50) throw new HttpError(400, 'Demasiados productos en un solo pedido');

  const getPerfume = db.prepare('SELECT * FROM perfumes WHERE id = ? AND active = 1');
  const items = b.items.flatMap((it) => {
    const qty = Math.floor(Number(it.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new HttpError(400, 'Cantidad inválida');
    if (it.combo_id) return comboLines(it, qty, getPerfume);
    const p = getPerfume.get(Number(it.perfume_id));
    if (!p) throw new HttpError(400, 'Uno de los perfumes ya no está disponible');
    if (presaleLockedId(p.id)) throw new HttpError(409, `${p.name}: ${PRESALE_LOCKED_MSG}`);
    if (it.decant_ml) {
      const d = decantSizes(p).find((x) => x.ml === Number(it.decant_ml));
      if (!d) throw new HttpError(409, `El decant de ${p.name} ya no está disponible`);
      // Costo del decant: proporcional al precio de compra del frasco.
      const cost = p.cost != null && p.size_ml ? Math.round((p.cost * d.ml / p.size_ml) * 100) / 100 : null;
      const label = [p.brand, p.name, `Decant ${d.ml} ml`].filter(Boolean).join(' · ');
      return { p, qty, price: d.price, label, decantMl: d.ml, cost, commission: 0 };
    }
    if (!canSell(p, qty)) throw new HttpError(409, noStock(p.name));
    const label = [p.brand, p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · ');
    return { p, qty, price: finalPrice(p), label, decantMl: null, cost: p.cost ?? null, commission: vendor ? p.commission : 0 };
  });

  const total = items.reduce((sum, { price, qty }) => sum + price * qty, 0);
  const totalCommission = items.reduce((sum, { commission, qty }) => sum + commission * qty, 0);
  const token = newToken(); // enlace de seguimiento (también para los clientes de los vendedores)

  return transaction(() => {
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO orders (vendor_id, source, track_token, client_name, client_phone, client_email, client_address, notes, total, total_commission,
                             delivery_method, delivery_city, recipient_name, recipient_ci, recipient_phone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        vendor ? vendor.id : null,
        vendor ? 'vendedor' : 'cliente',
        token,
        clientName,
        phone,
        email || null,
        delivery.address,
        text(b.notes, 1000),
        Math.round(total * 100) / 100,
        Math.round(totalCommission * 100) / 100,
        delivery.method,
        delivery.city,
        delivery.recipientName,
        delivery.recipientCi,
        delivery.recipientPhone
      );
    const insertItem = db.prepare(
      `INSERT INTO order_items (order_id, perfume_id, perfume_name, quantity, unit_price, unit_commission, unit_cost, decant_ml)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const { p, qty, price, label, decantMl, cost, commission } of items) {
      insertItem.run(lastInsertRowid, p.id, label, qty, price, commission, cost, decantMl);
    }
    takeStock(lastInsertRowid);
    db.prepare(`INSERT INTO order_history (order_id, status, note) VALUES (?, 'pendiente', 'Pedido creado')`).run(
      lastInsertRowid
    );
    return lastInsertRowid;
  });
}

route('POST', '/api/orders', async (ctx) => {
  const vendor = requireVendor(ctx);
  const id = createOrder(ctx.body, vendor);
  notifyOrder(id, 'created'); // en segundo plano
  return { order: loadOrder(id) };
});

// ---- Correos al cliente

// Dos formas de enviar: 'script' (Google Apps Script, no necesita contraseña de aplicación)
// o 'smtp' (Gmail u otro servidor con contraseña de aplicación).
const MAIL_KEYS = ['mail_mode', 'script_url', 'script_key', 'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_name', 'site_url'];

function getMailConfig() {
  const out = {
    mail_mode: '', script_url: '', script_key: '',
    smtp_host: 'smtp.gmail.com', smtp_port: '465', smtp_user: '', smtp_pass: '', smtp_name: 'Distinto SCZ', site_url: '',
  };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (MAIL_KEYS.includes(row.key) && row.value) out[row.key] = row.value;
  }
  if (!out.mail_mode) out.mail_mode = out.smtp_pass ? 'smtp' : 'script';
  if (!out.script_key) {
    out.script_key = crypto.randomBytes(12).toString('hex');
    db.prepare("INSERT INTO settings (key, value) VALUES ('script_key', ?) ON CONFLICT(key) DO NOTHING").run(out.script_key);
  }
  return out;
}

function mailEnabled(cfg = getMailConfig()) {
  return cfg.mail_mode === 'script' ? Boolean(cfg.script_url) : Boolean(cfg.smtp_user && cfg.smtp_pass);
}

async function deliver(to, subject, html) {
  const cfg = getMailConfig();
  if (cfg.mail_mode === 'script') {
    await sendViaScript({ url: cfg.script_url, key: cfg.script_key, name: cfg.smtp_name }, { to, subject, html });
    return;
  }
  await sendMail(
    { host: cfg.smtp_host, port: cfg.smtp_port, user: cfg.smtp_user, pass: cfg.smtp_pass, name: cfg.smtp_name },
    { to, subject, html }
  );
}

// Dirección pública cuando la página está publicada en un hosting (Railway la da sola).
function hostedUrl() {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL;
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return '';
}

// Avisa al cliente por correo. Devuelve 'sent', 'no-email', 'off' o el mensaje de error.
async function notifyOrder(id, kind) {
  const order = loadOrder(id);
  if (!order || !order.client_email) return 'no-email';
  const cfg = getMailConfig();
  if (!mailEnabled(cfg)) return 'off';
  const base = (publicUrl || cfg.site_url || hostedUrl() || '').replace(/\/+$/, '');
  const link = base && order.track_token ? `${base}/#/pedido/${order.track_token}` : '';
  const { subject, html } = orderEmail(order, kind, link);
  try {
    await deliver(order.client_email, subject, html);
    return 'sent';
  } catch (err) {
    console.log(`  No se pudo enviar el correo del pedido #${id}: ${err.message}`);
    return err.message;
  }
}

route('GET', '/api/admin/mail', async (ctx) => {
  requireAdmin(ctx);
  const { smtp_pass, ...cfg } = getMailConfig();
  return { mail: { ...cfg, has_password: Boolean(smtp_pass), enabled: mailEnabled() } };
});

route('PUT', '/api/admin/mail', async (ctx) => {
  requireAdmin(ctx);
  const b = ctx.body;
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const user = text(b.smtp_user, 150).toLowerCase();
  if (user && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user)) throw new HttpError(400, 'El correo de la tienda no es válido');
  const port = Math.floor(Number(b.smtp_port)) || 465;
  const mode = b.mail_mode === 'smtp' ? 'smtp' : 'script';
  const scriptUrl = text(b.script_url, 300);
  if (scriptUrl && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec\/?$/.test(scriptUrl)) {
    throw new HttpError(400, 'La dirección del script debe ser la "URL de la aplicación web" que termina en /exec');
  }
  transaction(() => {
    upsert.run('mail_mode', mode);
    if ('script_url' in b) upsert.run('script_url', scriptUrl);
    upsert.run('smtp_user', user);
    upsert.run('smtp_name', text(b.smtp_name, 80) || 'Distinto SCZ');
    upsert.run('smtp_host', text(b.smtp_host, 120) || 'smtp.gmail.com');
    upsert.run('smtp_port', String(port));
    upsert.run('site_url', text(b.site_url, 300));
    if (b.smtp_pass) upsert.run('smtp_pass', String(b.smtp_pass).replace(/\s+/g, '').slice(0, 200));
    if (b.clear) { upsert.run('smtp_pass', ''); upsert.run('script_url', ''); }
  });
  const { smtp_pass, ...cfg } = getMailConfig();
  return { mail: { ...cfg, has_password: Boolean(smtp_pass), enabled: mailEnabled() } };
});

route('POST', '/api/admin/mail/test', async (ctx) => {
  requireAdmin(ctx);
  const to = text(ctx.body.to, 150);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new HttpError(400, 'Escribe un correo válido para la prueba');
  if (!mailEnabled()) throw new HttpError(400, 'Primero completa y guarda la configuración del correo');
  try {
    await deliver(to, 'Correo de prueba · Distinto SCZ', orderEmail({
      id: 0, client_name: 'Distinto SCZ', status: 'confirmado', payment_status: 'pagado', total: 0,
      admin_note: 'Si ves este correo, los avisos a tus clientes funcionan.', items: [],
    }, 'status', '').html);
  } catch (err) {
    throw new HttpError(400, `No se pudo enviar: ${err.message}`);
  }
  return { ok: true };
});

// ---- Pedidos directos de clientes (sin cuenta)

function publicOrder(o) {
  return {
    id: o.id,
    token: o.track_token,
    client_name: o.client_name,
    client_phone: o.client_phone,
    client_email: o.client_email,
    client_address: o.client_address,
    delivery_method: o.delivery_method,
    delivery_city: o.delivery_city,
    recipient_name: o.recipient_name,
    recipient_ci: o.recipient_ci,
    recipient_phone: o.recipient_phone,
    notes: o.notes,
    status: o.status,
    admin_note: o.admin_note,
    payment_status: o.payment_status,
    has_proof: Boolean(o.payment_proof),
    total: o.total,
    created_at: o.created_at,
    items: o.items.map(({ perfume_name, quantity, unit_price }) => ({ perfume_name, quantity, unit_price })),
    history: o.history.map(({ status, note, created_at }) => ({ status, note, created_at })),
  };
}

function orderByToken(token) {
  const row = /^[a-f0-9]{64}$/.test(token) && db.prepare('SELECT id FROM orders WHERE track_token = ?').get(token);
  if (!row) throw new HttpError(404, 'Pedido no encontrado');
  return loadOrder(row.id);
}

route('POST', '/api/public/orders', async (ctx) => {
  if (closedToPublic(ctx)) throw new HttpError(403, 'La tienda abrirá muy pronto. Todavía no recibimos pedidos.');
  if (!ctx.user || ctx.user.role !== 'admin') {
    limit(`order:${clientIp(ctx.req)}`, 15, 60 * MINUTE, 'Hiciste demasiados pedidos seguidos. Escríbenos por WhatsApp si necesitas ayuda.');
  }
  const id = createOrder(ctx.body, null);
  notifyOrder(id, 'created'); // en segundo plano: el cliente no espera al correo
  return { order: publicOrder(loadOrder(id)) };
});

route('GET', '/api/public/orders/:token', async (ctx) => ({ order: publicOrder(orderByToken(ctx.params.token)) }));

route('POST', '/api/public/orders/:token/proof', async (ctx) => {
  limit(`proof:${clientIp(ctx.req)}`, 20, 60 * MINUTE, 'Demasiados archivos enviados. Intenta de nuevo más tarde.');
  const order = orderByToken(ctx.params.token);
  if (order.payment_status === 'pagado') throw new HttpError(400, 'Este pedido ya figura como pagado');
  const url = saveImage(ctx.body.data);
  transaction(() => {
    db.prepare(`UPDATE orders SET payment_proof = ?, updated_at = datetime('now') WHERE id = ?`).run(url, order.id);
    db.prepare(`INSERT INTO order_history (order_id, status, note) VALUES (?, ?, 'El cliente envió su comprobante de pago')`).run(
      order.id,
      order.status
    );
  });
  return { order: publicOrder(loadOrder(order.id)) };
});

// Borra pedidos (por ejemplo, los de prueba) junto con sus productos, historial y comprobante.
function deleteOrders(ids) {
  const clean = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!clean.length) throw new HttpError(400, 'No se eligió ningún pedido');
  const getProof = db.prepare('SELECT payment_proof FROM orders WHERE id = ?');
  const proofs = clean.map((id) => getProof.get(id)?.payment_proof).filter(Boolean);
  const deleted = transaction(() => {
    const del = db.prepare('DELETE FROM orders WHERE id = ?');
    const getStatus = db.prepare('SELECT status FROM orders WHERE id = ?');
    let n = 0;
    const getOrder = db.prepare('SELECT id, client_name, total, created_at FROM orders WHERE id = ?');
    const getLines = db.prepare('SELECT perfume_name, quantity, unit_price FROM order_items WHERE order_id = ?');
    for (const id of clean) {
      const o = getOrder.get(id);
      if (o) logActivity('pedido borrado', `Se borró el pedido #${o.id} de ${o.client_name} (${o.created_at.slice(0, 10)}): ${linesText(getLines.all(id), 'unit_price')}`, -o.total);
      // Un pedido eliminado sin entregar (por ejemplo, de prueba) devuelve sus unidades al inventario.
      if (getStatus.get(id)?.status !== 'entregado') returnStock(id);
      db.prepare("DELETE FROM lot_allocations WHERE source = 'item' AND source_id IN (SELECT id FROM order_items WHERE order_id = ?)").run(id);
      n += Number(del.run(id).changes);
    }
    // Si ya no queda ningún pedido, la numeración vuelve a empezar en #1.
    if (!db.prepare('SELECT 1 FROM orders LIMIT 1').get()) {
      db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('orders', 'order_items', 'order_history')").run();
    }
    return n;
  });
  for (const url of proofs) {
    if (url.startsWith('/uploads/')) fs.rmSync(path.join(UPLOAD_DIR, path.basename(url)), { force: true });
  }
  return deleted;
}

route('DELETE', '/api/orders/:id', async (ctx) => {
  requireAdminPassword(ctx);
  const deleted = deleteOrders([ctx.params.id]);
  if (!deleted) throw new HttpError(404, 'Pedido no encontrado');
  return { deleted };
});

route('POST', '/api/admin/orders/delete', async (ctx) => {
  requireAdminPassword(ctx);
  if (!Array.isArray(ctx.body.ids)) throw new HttpError(400, 'No se eligió ningún pedido');
  return { deleted: deleteOrders(ctx.body.ids.slice(0, 1000)) };
});

// Devolución de un pedido de la página: todo o una parte. Las unidades vuelven al stock.
route('POST', '/api/orders/:id/return', async (ctx) => {
  requireAdminPassword(ctx);
  const id = Number(ctx.params.id);
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  if (order.status === 'cancelado') throw new HttpError(400, 'Este pedido ya está cancelado');
  const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(id);
  const wanted = new Map((Array.isArray(ctx.body.items) ? ctx.body.items : []).map((it) => [Number(it.item_id), Math.floor(Number(it.quantity)) || 0]));
  const returns = items.map((it) => {
    const qty = wanted.get(it.id) || 0;
    if (qty < 0 || qty > it.quantity) throw new HttpError(400, `Cantidad inválida para ${it.perfume_name}`);
    return { it, qty };
  }).filter((r) => r.qty > 0);
  if (!returns.length) throw new HttpError(400, 'Indica cuántas unidades te devolvieron');
  const all = returns.length === items.length && returns.every((r) => r.qty === r.it.quantity);
  const note = `Devolución: ${returns.map((r) => `${r.qty} × ${r.it.perfume_name}`).join(', ')}${text(ctx.body.note, 200) ? ` · ${text(ctx.body.note, 200)}` : ''}`;
  transaction(() => {
    if (order.stock_taken) {
      const give = db.prepare('UPDATE perfumes SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
      for (const r of returns) {
        if (r.it.decant_ml) continue; // un decant devuelto no vuelve al stock de frascos sellados
        if (r.it.perfume_id) give.run(r.qty, r.it.perfume_id);
        releaseLots('item', r.it.id, r.qty); // vuelven a su lote de compra
      }
    }
    if (all) {
      // Devolución total: el pedido queda cancelado (no cuenta en reportes ni ranking).
      db.prepare(`UPDATE orders SET status = 'cancelado', admin_note = ?, stock_taken = 0, updated_at = datetime('now') WHERE id = ?`).run(note, id);
      db.prepare(`INSERT INTO order_history (order_id, status, note) VALUES (?, 'cancelado', ?)`).run(id, note);
    } else {
      for (const r of returns) {
        if (r.qty === r.it.quantity) db.prepare('DELETE FROM order_items WHERE id = ?').run(r.it.id);
        else {
          db.prepare('UPDATE order_items SET quantity = quantity - ? WHERE id = ?').run(r.qty, r.it.id);
          const cost = allocCost('item', r.it.id);
          if (cost != null) db.prepare('UPDATE order_items SET unit_cost = ? WHERE id = ?').run(cost, r.it.id);
        }
      }
      const t = db.prepare('SELECT COALESCE(SUM(quantity * unit_price), 0) AS total, COALESCE(SUM(quantity * unit_commission), 0) AS comm FROM order_items WHERE order_id = ?').get(id);
      db.prepare(`UPDATE orders SET total = ?, total_commission = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(Math.round(t.total * 100) / 100, Math.round(t.comm * 100) / 100, id);
      db.prepare('INSERT INTO order_history (order_id, status, note) VALUES (?, ?, ?)').run(id, order.status, note);
    }
  });
  logActivity('devolución', `Pedido #${id} (${order.client_name}): ${note}`, -returns.reduce((n, r) => n + r.qty * r.it.unit_price, 0));
  return { order: loadOrder(id), full: all };
});

route('PATCH', '/api/orders/:id/payment', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const status = text(ctx.body.payment_status, 20);
  if (!PAYMENT_STATUSES.includes(status)) throw new HttpError(400, 'Estado de pago inválido');
  const order = db.prepare('SELECT status FROM orders WHERE id = ?').get(id);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  transaction(() => {
    db.prepare(`UPDATE orders SET payment_status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, id);
    db.prepare('INSERT INTO order_history (order_id, status, note) VALUES (?, ?, ?)').run(
      id,
      order.status,
      status === 'pagado' ? 'Pago confirmado' : 'Pago marcado como pendiente'
    );
  });
  const email = status === 'pagado' ? await notifyOrder(id, 'paid') : 'no-email';
  return { order: loadOrder(id), email };
});

// ---- Ajustes de la tienda (QR de pago, WhatsApp)

const SETTING_KEYS = ['payment_qr', 'whatsapp', 'coming_soon', 'black_friday', 'black_friday_end', 'raffle_on', 'raffle_date', 'raffle_prizes', 'brand_lines',
  'xmas', 'xmas_end', 'xmas_phrase', 'xmas_hero', 'ny', 'ny_end', 'ny_phrase', 'presale_on', 'presale_date'];
const DEFAULT_SETTINGS = {
  payment_qr: '/img/qr-yape.jpg', whatsapp: '59163626511', coming_soon: '',
  black_friday: '1', black_friday_end: '2026-11-30T23:59', // diseño Black Friday y fecha en que termina la oferta
  raffle_on: '1', raffle_date: '2026-11-30T20:00', raffle_prizes: 'Yara Elixir|Asad clásico', // sorteo (premios separados por |)
  xmas: '1', xmas_end: '2027-01-06T23:59', xmas_phrase: '0', // tema de Navidad: se apaga solo después de xmas_end
  // Tema de Año Nuevo (reemplaza a la Navidad mientras está encendido) y preventa con fecha de revelación de precios.
  ny: '1', ny_end: '2027-01-31T23:59', ny_phrase: 'Empieza tu *2027* de la mejor manera',
  presale_on: '1', presale_date: '2027-01-05T00:00',
};

function getSettings() {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    if (SETTING_KEYS.includes(row.key) && row.value) out[row.key] = row.value;
  }
  return out;
}

route('GET', '/api/settings', async () => ({ settings: getSettings() }));

// Direcciones para abrir la página desde el celular: red local y enlace público (COMPARTIR.bat).
let publicUrl = null;
route('GET', '/api/admin/share', async (ctx) => {
  requireAdmin(ctx);
  return {
    sharing: Boolean(process.env.SHARE),
    public: publicUrl,
    lan: lanAddresses().map((ip) => `http://${ip}:${PORT}`),
  };
});

route('PUT', '/api/admin/settings', async (ctx) => {
  requireAdmin(ctx);
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if ('payment_qr' in ctx.body) upsert.run('payment_qr', text(ctx.body.payment_qr, 500));
  if ('whatsapp' in ctx.body) upsert.run('whatsapp', text(ctx.body.whatsapp, 30).replace(/[^\d]/g, ''));
  if ('coming_soon' in ctx.body) upsert.run('coming_soon', ctx.body.coming_soon ? '1' : '');
  if ('black_friday' in ctx.body) upsert.run('black_friday', ctx.body.black_friday ? '1' : '0');
  if ('raffle_on' in ctx.body) upsert.run('raffle_on', ctx.body.raffle_on ? '1' : '0');
  if ('raffle_date' in ctx.body) {
    const d = text(ctx.body.raffle_date, 20);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(d)) throw new HttpError(400, 'Fecha del sorteo inválida');
    upsert.run('raffle_date', d);
  }
  if ('raffle_prizes' in ctx.body) {
    const prizes = (Array.isArray(ctx.body.raffle_prizes) ? ctx.body.raffle_prizes : String(ctx.body.raffle_prizes).split('|'))
      .map((x) => text(x, 80)).filter(Boolean).slice(0, 10);
    if (!prizes.length) throw new HttpError(400, 'Escribe al menos un premio');
    upsert.run('raffle_prizes', prizes.join('|'));
  }
  // Pestaña del catálogo de cada marca (solo las que cambian respecto a la clasificación inicial).
  if ('brand_lines' in ctx.body) {
    const src = ctx.body.brand_lines && typeof ctx.body.brand_lines === 'object' ? ctx.body.brand_lines : {};
    const out = {};
    for (const [k, v] of Object.entries(src).slice(0, 300)) {
      const key = text(k, 60).toLowerCase();
      if (key && ['disenador', 'arabe', 'nicho'].includes(v)) out[key] = v;
    }
    upsert.run('brand_lines', JSON.stringify(out));
  }
  if ('xmas' in ctx.body) upsert.run('xmas', ctx.body.xmas ? '1' : '0');
  if ('xmas_end' in ctx.body) {
    const end = text(ctx.body.xmas_end, 20);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(end)) throw new HttpError(400, 'Fecha de fin del tema de Navidad inválida');
    upsert.run('xmas_end', end);
  }
  if ('ny' in ctx.body) upsert.run('ny', ctx.body.ny ? '1' : '0');
  if ('presale_on' in ctx.body) upsert.run('presale_on', ctx.body.presale_on ? '1' : '0');
  for (const [key, label] of [['ny_end', 'de fin del tema de Año Nuevo'], ['presale_date', 'de la preventa']]) {
    if (!(key in ctx.body)) continue;
    const d = text(ctx.body[key], 20);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(d)) throw new HttpError(400, `Fecha ${label} inválida`);
    upsert.run(key, d);
  }
  if ('ny_phrase' in ctx.body) {
    const ph = text(ctx.body.ny_phrase, 90);
    if (!ph) throw new HttpError(400, 'Escribe la frase de Año Nuevo');
    upsert.run('ny_phrase', ph);
  }
  // Perfume de la portada de Navidad: un id de perfume, o vacío = se elige solo.
  if ('xmas_hero' in ctx.body) {
    const id = Number(ctx.body.xmas_hero) || 0;
    if (id && !db.prepare('SELECT id FROM perfumes WHERE id = ?').get(id)) throw new HttpError(404, 'Perfume no encontrado');
    upsert.run('xmas_hero', id ? String(id) : '');
  }
  if ('xmas_phrase' in ctx.body) {
    const ph = text(ctx.body.xmas_phrase, 90);
    if (!ph) throw new HttpError(400, 'Elige o escribe la frase del banner');
    upsert.run('xmas_phrase', ph);
  }
  if ('black_friday_end' in ctx.body) {
    const end = text(ctx.body.black_friday_end, 20);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(end)) throw new HttpError(400, 'Fecha de fin inválida');
    upsert.run('black_friday_end', end);
  }
  return { settings: getSettings() };
});

route('GET', '/api/orders', async (ctx) => {
  const user = requireMember(ctx);
  const where = [];
  const params = [];
  if (user.role === 'vendor') {
    where.push('o.vendor_id = ?');
    params.push(user.id);
  } else if (ctx.query.get('vendor')) {
    where.push('o.vendor_id = ?');
    params.push(Number(ctx.query.get('vendor')));
  }
  const status = ctx.query.get('status');
  if (status && ORDER_STATUSES.includes(status)) {
    where.push('o.status = ?');
    params.push(status);
  }
  const source = ctx.query.get('source');
  if (user.role === 'admin' && (source === 'cliente' || source === 'vendedor')) {
    where.push('o.source = ?');
    params.push(source);
  }
  const orders = db
    .prepare(
      `SELECT o.*, COALESCE(u.name, o.legacy_vendor) AS vendor_name,
              (SELECT COALESCE(SUM(quantity), 0) FROM order_items WHERE order_id = o.id) AS units
       FROM orders o LEFT JOIN users u ON u.id = o.vendor_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY o.id DESC LIMIT 500`
    )
    .all(...params);
  const getItems = db.prepare('SELECT id, perfume_name, quantity, unit_price, unit_commission FROM order_items WHERE order_id = ?');
  for (const o of orders) o.items = getItems.all(o.id);
  return { orders, statuses: ORDER_STATUSES };
});

route('GET', '/api/orders/:id', async (ctx) => {
  const user = requireMember(ctx);
  const order = loadOrder(Number(ctx.params.id));
  if (!order || (user.role === 'vendor' && order.vendor_id !== user.id)) throw new HttpError(404, 'Pedido no encontrado');
  return { order };
});

route('PATCH', '/api/orders/:id/status', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const status = text(ctx.body.status, 20);
  if (!ORDER_STATUSES.includes(status)) throw new HttpError(400, 'Estado inválido');
  const current = db.prepare('SELECT status FROM orders WHERE id = ?').get(id);
  if (!current) throw new HttpError(404, 'Pedido no encontrado');
  const note = text(ctx.body.note, 500);
  transaction(() => {
    if (status === 'cancelado' && current.status !== 'cancelado') returnStock(id);
    if (status !== 'cancelado' && current.status === 'cancelado') takeStock(id);
    db.prepare(`UPDATE orders SET status = ?, admin_note = ?, updated_at = datetime('now') WHERE id = ?`).run(
      status,
      note || null,
      id
    );
    db.prepare('INSERT INTO order_history (order_id, status, note) VALUES (?, ?, ?)').run(id, status, note || null);
  });
  const email = await notifyOrder(id, 'status');
  return { order: loadOrder(id), email };
});

route('POST', '/api/orders/:id/cancel', async (ctx) => {
  const vendor = requireVendor(ctx);
  const id = Number(ctx.params.id);
  const order = db.prepare('SELECT * FROM orders WHERE id = ? AND vendor_id = ?').get(id, vendor.id);
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  if (order.status !== 'pendiente') throw new HttpError(400, 'Solo puedes cancelar pedidos pendientes');
  transaction(() => {
    returnStock(id);
    db.prepare(`UPDATE orders SET status = 'cancelado', updated_at = datetime('now') WHERE id = ?`).run(id);
    db.prepare(`INSERT INTO order_history (order_id, status, note) VALUES (?, 'cancelado', 'Cancelado por el vendedor')`).run(id);
  });
  return { order: loadOrder(id) };
});

// ---- Ranking (solo cuentan los pedidos ENTREGADOS del mes)

function ranking(month) {
  return db
    .prepare(
      `SELECT u.id, u.name, u.city,
              COUNT(o.id) AS orders,
              COALESCE(SUM((SELECT SUM(quantity) FROM order_items WHERE order_id = o.id)), 0) AS units,
              COALESCE(SUM(o.total), 0) AS sales,
              COALESCE(SUM(o.total_commission), 0) AS commission
       FROM users u
       JOIN orders o ON o.vendor_id = u.id
        AND o.status = 'entregado'
        AND strftime('%Y-%m', o.created_at, 'localtime') = ?
       WHERE u.role = 'vendor'
       GROUP BY u.id
       ORDER BY sales DESC, units DESC, orders DESC, u.name`
    )
    .all(month)
    .map((r, i) => ({ position: i + 1, ...r }));
}

route('GET', '/api/ranking', async (ctx) => {
  const user = requireMember(ctx);
  let month = ctx.query.get('month') || currentMonth();
  if (!/^\d{4}-\d{2}$/.test(month)) month = currentMonth();
  let rows = ranking(month);
  if (user.role !== 'admin') {
    // Los vendedores ven posiciones y unidades, pero no la comisión de los demás.
    rows = rows.map(({ commission, ...r }) => (r.id === user.id ? { ...r, commission, me: true } : r));
  }
  return { month, ranking: rows };
});

route('GET', '/api/vendor/stats', async (ctx) => {
  const vendor = requireVendor(ctx);
  const month = currentMonth();
  const stat = (extra, ...p) =>
    db
      .prepare(
        `SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS sales, COALESCE(SUM(total_commission), 0) AS commission
         FROM orders WHERE vendor_id = ? ${extra}`
      )
      .get(vendor.id, ...p);
  const rank = ranking(month).find((r) => r.id === vendor.id);
  return {
    month,
    delivered: stat(`AND status = 'entregado' AND strftime('%Y-%m', created_at, 'localtime') = ?`, month),
    inProgress: stat(`AND status NOT IN ('entregado', 'cancelado')`),
    position: rank ? rank.position : null,
  };
});

// ---- Administración

route('GET', '/api/admin/summary', async (ctx) => {
  requireAdmin(ctx);
  const one = (sql, ...p) => Object.values(db.prepare(sql).get(...p))[0];
  return {
    activePerfumes: one('SELECT COUNT(*) FROM perfumes WHERE active = 1'),
    visitorsToday: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE kind = 'view' AND day = date('now', 'localtime')`),
    visitorsLive: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE at >= datetime('now', '-5 minutes')`),
    lowStock: db.prepare('SELECT id, brand, name, size_ml, stock FROM perfumes WHERE active = 1 AND stock IS NOT NULL AND stock <= 3 ORDER BY stock, name').all(),
    openOrders: one(`SELECT COUNT(*) FROM orders WHERE status NOT IN ('entregado', 'cancelado')`),
    openCustomerOrders: one(`SELECT COUNT(*) FROM orders WHERE source = 'cliente' AND status NOT IN ('entregado', 'cancelado')`),
    unpaidCustomerOrders: one(
      `SELECT COUNT(*) FROM orders WHERE source = 'cliente' AND payment_status = 'pendiente' AND status != 'cancelado'`
    ),
    monthSales: one(
      `SELECT COALESCE(SUM(total), 0) FROM orders WHERE status = 'entregado' AND strftime('%Y-%m', created_at, 'localtime') = ?`,
      currentMonth()
    ),
  };
});

route('GET', '/api/admin/vendors', async (ctx) => {
  requireAdmin(ctx);
  const status = ctx.query.get('status');
  const filter = VENDOR_STATUSES.includes(status) ? 'AND u.status = ?' : '';
  const params = filter ? [status] : [];
  const vendors = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.phone, u.city, u.message, u.status, u.created_at, u.reviewed_at,
              (SELECT COUNT(*) FROM orders WHERE vendor_id = u.id) AS orders
       FROM users u WHERE u.role = 'vendor' ${filter}
       ORDER BY CASE u.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, u.created_at DESC`
    )
    .all(...params);
  return { vendors };
});

route('PATCH', '/api/admin/vendors/:id', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const status = text(ctx.body.status, 20);
  if (!VENDOR_STATUSES.includes(status)) throw new HttpError(400, 'Estado inválido');
  const { changes } = db
    .prepare(`UPDATE users SET status = ?, reviewed_at = datetime('now') WHERE id = ? AND role = 'vendor'`)
    .run(status, id);
  if (!changes) throw new HttpError(404, 'Vendedor no encontrado');
  if (status !== 'approved') db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  return { ok: true };
});

route('DELETE', '/api/admin/vendors/:id', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const { changes } = db.prepare(`DELETE FROM users WHERE id = ? AND role = 'vendor'`).run(id);
  if (!changes) throw new HttpError(404, 'Vendedor no encontrado');
  return { ok: true };
});

function perfumeFields(b) {
  const name = text(b.name, 120);
  if (!name) throw new HttpError(400, 'El nombre del perfume es obligatorio');
  const size = b.size_ml === '' || b.size_ml == null ? null : Math.floor(Number(b.size_ml));
  return [
    name,
    text(b.brand, 80),
    text(b.category, 40),
    Number.isFinite(size) && size > 0 ? size : null,
    text(b.description, 2000),
    text(b.image, 500),
    money(b.suggested_price),
    money(b.commission ?? 0), // ya no hay vendedores: sin comisión si no viene
    b.active === false || b.active === 0 || b.active === '0' ? 0 : 1,
    stockValue(b.stock),
    costValue(b.cost),
    discountValue(b.discount_bs, money(b.suggested_price)),
    b.bestseller === true || b.bestseller === 1 || b.bestseller === '1' || b.bestseller === 'on' ? 1 : 0,
    AVAILABILITY.includes(b.availability) ? b.availability : 'auto',
    b.decants_on === true || b.decants_on === 1 || b.decants_on === '1' || b.decants_on === 'on' ? 1 : 0,
    JSON.stringify(decantsValue(b.decants)),
  ];
}

// Descuento en Bs: de 0 hasta menos que el precio de venta.
function discountValue(value, price) {
  if (value === '' || value == null) return 0;
  const n = Math.round(Number(value) * 100) / 100;
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'El descuento debe ser un monto en Bs (0 o más)');
  if (n > 0 && n >= price) throw new HttpError(400, 'El descuento debe ser menor que el precio de venta');
  return n;
}

// Precio de compra: vacío = sin registrar.
function costValue(value) {
  if (value === '' || value == null) return null;
  return money(value);
}

// Unidades en inventario: vacío = sin control de stock.
function stockValue(value) {
  if (value === '' || value == null) return null;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 0 || n > 100000) throw new HttpError(400, 'El stock debe ser un número de 0 en adelante');
  return n;
}

route('GET', '/api/admin/perfumes', async (ctx) => {
  requireAdmin(ctx);
  const flags = showcaseFlags();
  return { perfumes: db.prepare('SELECT * FROM perfumes ORDER BY active DESC, brand, name').all().map((p) => ({ ...p, ...flags(p) })) };
});

// Marca o quita un perfume de "Lo nuevo" / "El mejor regalo". Al marcarlo queda primero en la lista.
route('PATCH', '/api/admin/perfumes/:id/showcase', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const list = ctx.body.list;
  if (!SHOWCASES[list]) throw new HttpError(400, 'Lista inválida');
  if (!db.prepare('SELECT 1 FROM perfumes WHERE id = ?').get(id)) throw new HttpError(404, 'Perfume no encontrado');
  const ids = showcaseIds(list).filter((x) => x !== id);
  if (ctx.body.on) ids.unshift(id);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(SHOWCASES[list], JSON.stringify(ids.slice(0, 200)));
  return { ok: true, ids };
});

route('POST', '/api/admin/perfumes', async (ctx) => {
  requireAdmin(ctx);
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO perfumes (name, brand, category, size_ml, description, image, suggested_price, commission, active, stock, cost, discount_bs, bestseller, availability, decants_on, decants)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(...perfumeFields(ctx.body));
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(lastInsertRowid) };
});

route('PUT', '/api/admin/perfumes/:id', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const { changes } = db
    .prepare(
      `UPDATE perfumes SET name = ?, brand = ?, category = ?, size_ml = ?, description = ?, image = ?,
              suggested_price = ?, commission = ?, active = ?, stock = ?, cost = ?, discount_bs = ?, bestseller = ?, availability = ?, decants_on = ?, decants = ? WHERE id = ?`
    )
    .run(...perfumeFields(ctx.body), id);
  if (!changes) throw new HttpError(404, 'Perfume no encontrado');
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

// Ajuste rápido del inventario: { stock } fija la cantidad, { add } suma o resta unidades.
route('PATCH', '/api/admin/perfumes/:id/stock', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const p = db.prepare('SELECT stock FROM perfumes WHERE id = ?').get(id);
  if (!p) throw new HttpError(404, 'Perfume no encontrado');
  let stock;
  if ('add' in ctx.body) {
    const add = Math.trunc(Number(ctx.body.add));
    if (!Number.isFinite(add)) throw new HttpError(400, 'Cantidad inválida');
    // Si hay unidades vendidas por adelantado (stock negativo), sumar las cubre primero.
    stock = (p.stock || 0) < 0 ? p.stock + add : Math.max(0, (p.stock || 0) + add);
  } else {
    stock = stockValue(ctx.body.stock);
  }
  db.prepare('UPDATE perfumes SET stock = ? WHERE id = ?').run(stock, id);
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

route('PATCH', '/api/admin/perfumes/:id/availability', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const value = AVAILABILITY.includes(ctx.body.availability) ? ctx.body.availability : 'auto';
  const { changes } = db.prepare('UPDATE perfumes SET availability = ? WHERE id = ?').run(value, id);
  if (!changes) throw new HttpError(404, 'Perfume no encontrado');
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

route('PATCH', '/api/admin/perfumes/:id/discount', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const p = db.prepare('SELECT suggested_price FROM perfumes WHERE id = ?').get(id);
  if (!p) throw new HttpError(404, 'Perfume no encontrado');
  db.prepare('UPDATE perfumes SET discount_bs = ? WHERE id = ?').run(discountValue(ctx.body.discount_bs, p.suggested_price), id);
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

route('PATCH', '/api/admin/perfumes/:id/bestseller', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const { changes } = db.prepare('UPDATE perfumes SET bestseller = ? WHERE id = ?').run(ctx.body.bestseller ? 1 : 0, id);
  if (!changes) throw new HttpError(404, 'Perfume no encontrado');
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

// ---- Stock: inventario con precio de compra y reportes en Excel (solo administrador)

route('GET', '/api/admin/inventory', async (ctx) => {
  requireAdmin(ctx);
  const perfumes = db.prepare(
    `SELECT p.id, p.name, p.brand, p.size_ml, p.active, p.stock, p.cost, p.store_price, p.suggested_price, p.discount_bs,
            COALESCE((SELECT SUM(i.quantity) FROM order_items i JOIN orders o ON o.id = i.order_id
                      WHERE i.perfume_id = p.id AND o.status != 'cancelado'), 0) AS sold_web,
            COALESCE((SELECT SUM(m.quantity) FROM manual_sales m WHERE m.perfume_id = p.id), 0) AS sold_outside,
            (SELECT MAX(purchased_at) FROM purchases WHERE perfume_id = p.id) AS last_purchase
     FROM perfumes p ORDER BY p.brand, p.name`
  ).all();
  // Lotes que aún tienen unidades, para ver a qué precio se compró lo que queda en stock.
  const lots = db.prepare('SELECT perfume_id, remaining, unit_cost, purchased_at FROM purchases WHERE remaining > 0 ORDER BY purchased_at, id').all();
  for (const p of perfumes) p.lots = lots.filter((l) => l.perfume_id === p.id).map(({ remaining, unit_cost, purchased_at }) => ({ remaining, unit_cost, purchased_at }));
  // Últimas ventas y compras, agrupadas por ticket (una operación puede tener varios perfumes).
  const group = (rows, dateKey) => {
    const map = new Map();
    for (const r of rows) {
      const key = r.ticket || `id${r.id}`;
      if (!map.has(key)) map.set(key, { id: r.id, date: r[dateKey], note: r.note || r.supplier || '', lines: [] });
      map.get(key).lines.push(r);
    }
    return [...map.values()].slice(0, 20);
  };
  const sales = group(db.prepare('SELECT * FROM manual_sales ORDER BY sold_at DESC, id DESC LIMIT 200').all(), 'sold_at');
  const purchases = group(db.prepare('SELECT * FROM purchases ORDER BY purchased_at DESC, id DESC LIMIT 200').all(), 'purchased_at');
  const writeoffs = group(db.prepare('SELECT *, reason AS note FROM stock_writeoffs ORDER BY written_at DESC, id DESC LIMIT 200').all(), 'written_at');
  return { perfumes, sales, purchases, writeoffs };
});

// Solo toca los datos del inventario: el precio del catálogo y las comisiones no cambian.
route('PATCH', '/api/admin/perfumes/:id/inventory', async (ctx) => {
  requireAdmin(ctx);
  const id = Number(ctx.params.id);
  const p = db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id);
  if (!p) throw new HttpError(404, 'Perfume no encontrado');
  const b = ctx.body;
  db.prepare('UPDATE perfumes SET stock = ?, cost = ?, store_price = ? WHERE id = ?').run(
    'stock' in b ? stockValue(b.stock) : p.stock,
    'cost' in b ? costValue(b.cost) : p.cost,
    'store_price' in b ? costValue(b.store_price) : p.store_price,
    id
  );
  return { perfume: db.prepare('SELECT * FROM perfumes WHERE id = ?').get(id) };
});

// Anota un movimiento en el registro (no se puede borrar desde la página).
function logActivity(action, detail, amount = null) {
  db.prepare('INSERT INTO activity (action, detail, amount) VALUES (?, ?, ?)').run(action, String(detail).slice(0, 1000), amount);
}
const linesText = (rows, priceKey) => rows.map((r) => `${r.quantity ?? r.qty} × ${r.perfume_name ?? r.label} (${(r[priceKey] ?? r.price).toFixed(2)} c/u)`).join(', ');

// Líneas de una venta o compra con varios perfumes: [{ perfume_id, quantity, <precio> }].
function readLines(items, priceKey, priceLabel) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new HttpError(400, 'Agrega al menos un perfume');
  if (list.length > 50) throw new HttpError(400, 'Demasiados perfumes en una sola operación');
  const getPerfume = db.prepare('SELECT * FROM perfumes WHERE id = ?');
  return list.map((it) => {
    const p = getPerfume.get(Number(it.perfume_id));
    if (!p) throw new HttpError(400, 'Elige el perfume en cada fila');
    const qty = Math.floor(Number(it.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 9999) throw new HttpError(400, `Cantidad inválida para ${p.name}`);
    if (it[priceKey] === '' || it[priceKey] == null) throw new HttpError(400, `Escribe el ${priceLabel} de ${p.name}`);
    return { p, qty, price: money(it[priceKey]), label: [p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · ') };
  });
}
const validDay = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : db.prepare("SELECT date('now', 'localtime') AS d").get().d);

// Venta fuera de la página (uno o varios perfumes): baja el stock con el precio que tú pongas.
route('POST', '/api/admin/manual-sales', async (ctx) => {
  requireAdmin(ctx);
  const b = ctx.body;
  const lines = readLines(b.items || [b], 'unit_price', 'precio de venta');
  const soldAt = validDay(b.sold_at);
  const ticket = newToken().slice(0, 12);
  // Una venta hecha en persona SIEMPRE se guarda: si el stock no alcanzaba, queda en negativo y se avisa.
  const warnings = [];
  transaction(() => {
    const getStock = db.prepare('SELECT stock FROM perfumes WHERE id = ?');
    const take = db.prepare('UPDATE perfumes SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL');
    const insert = db.prepare(
      `INSERT INTO manual_sales (ticket, perfume_id, perfume_name, brand, quantity, unit_price, unit_cost, sold_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const { p, qty, price, label } of lines) {
      const { stock } = getStock.get(p.id);
      if (stock != null && stock < qty) warnings.push(`${p.name}: el stock quedó en ${stock - qty}. Revisa su stock.`);
      take.run(qty, p.id);
      const { lastInsertRowid } = insert.run(ticket, p.id, label, p.brand || '', qty, price, p.cost ?? null, soldAt, text(b.note, 200));
      const cost = consumeLots(p.id, qty, 'manual', lastInsertRowid);
      if (cost != null) db.prepare('UPDATE manual_sales SET unit_cost = ? WHERE id = ?').run(cost, lastInsertRowid);
    }
    const total = lines.reduce((n, l) => n + l.qty * l.price, 0);
    logActivity('venta', `Venta fuera de la página del ${soldAt}: ${linesText(lines, 'price')}${b.note ? ` · ${text(b.note, 200)}` : ''}`, total);
  });
  const saved = db.prepare('SELECT * FROM manual_sales WHERE ticket = ?').all(ticket);
  return { ok: true, ticket, saved, warnings };
});

// Borrar una venta registrada por error (con todos sus perfumes): las unidades vuelven al stock.
route('DELETE', '/api/admin/manual-sales/:id', async (ctx) => {
  requireAdminPassword(ctx);
  const sale = db.prepare('SELECT * FROM manual_sales WHERE id = ?').get(Number(ctx.params.id));
  if (!sale) throw new HttpError(404, 'Venta no encontrada');
  const rows = sale.ticket ? db.prepare('SELECT * FROM manual_sales WHERE ticket = ?').all(sale.ticket) : [sale];
  transaction(() => {
    const give = db.prepare('UPDATE perfumes SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
    for (const r of rows) {
      if (r.perfume_id) give.run(r.quantity, r.perfume_id);
      releaseLots('manual', r.id);
      db.prepare('DELETE FROM manual_sales WHERE id = ?').run(r.id);
    }
    logActivity('venta borrada', `Se borró la venta del ${sale.sold_at}: ${linesText(rows, 'unit_price')}`, -rows.reduce((n, r) => n + r.quantity * r.unit_price, 0));
  });
  return { ok: true };
});

// Devolución de una venta fuera de la página: todo o una parte. Las unidades vuelven al stock.
route('POST', '/api/admin/manual-sales/return', async (ctx) => {
  requireAdminPassword(ctx);
  const list = (Array.isArray(ctx.body.items) ? ctx.body.items : [])
    .map((it) => ({ id: Number(it.id), qty: Math.floor(Number(it.quantity)) || 0 })).filter((r) => r.qty > 0);
  if (!list.length) throw new HttpError(400, 'Indica cuántas unidades te devolvieron');
  const get = db.prepare('SELECT * FROM manual_sales WHERE id = ?');
  transaction(() => {
    const give = db.prepare('UPDATE perfumes SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
    for (const r of list) {
      const row = get.get(r.id);
      if (!row) throw new HttpError(404, 'Venta no encontrada');
      if (r.qty > row.quantity) throw new HttpError(400, `Cantidad inválida para ${row.perfume_name}`);
      if (row.perfume_id) give.run(r.qty, row.perfume_id);
      releaseLots('manual', row.id, r.qty);
      if (r.qty === row.quantity) db.prepare('DELETE FROM manual_sales WHERE id = ?').run(row.id);
      else {
        db.prepare('UPDATE manual_sales SET quantity = quantity - ? WHERE id = ?').run(r.qty, row.id);
        const cost = allocCost('manual', row.id);
        if (cost != null) db.prepare('UPDATE manual_sales SET unit_cost = ? WHERE id = ?').run(cost, row.id);
      }
      logActivity('devolución', `Devolución de la venta del ${row.sold_at}: ${r.qty} × ${row.perfume_name}`, -r.qty * row.unit_price);
    }
  });
  return { ok: true };
});

// Compra de mercadería (uno o varios perfumes): suma al stock y actualiza el precio de compra.
route('POST', '/api/admin/purchases', async (ctx) => {
  requireAdmin(ctx);
  const b = ctx.body;
  const lines = readLines(b.items, 'unit_cost', 'precio de compra');
  const day = validDay(b.purchased_at);
  const ticket = newToken().slice(0, 12);
  transaction(() => {
    const add = db.prepare('UPDATE perfumes SET stock = COALESCE(stock, 0) + ?, cost = ? WHERE id = ?');
    const insert = db.prepare(
      `INSERT INTO purchases (ticket, perfume_id, perfume_name, brand, quantity, unit_cost, purchased_at, supplier, remaining)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const { p, qty, price, label } of lines) {
      // Si había unidades vendidas por adelantado (stock negativo), esta compra las cubre primero.
      const owed = Math.max(0, -(db.prepare('SELECT stock FROM perfumes WHERE id = ?').get(p.id).stock || 0));
      add.run(qty, price, p.id);
      insert.run(ticket, p.id, label, p.brand || '', qty, price, day, text(b.supplier, 120), Math.max(0, qty - owed));
    }
    logActivity('compra', `Compra del ${day}: ${linesText(lines, 'price')}${b.supplier ? ` · ${text(b.supplier, 120)}` : ''}`, lines.reduce((n, l) => n + l.qty * l.price, 0));
  });
  return { ok: true, ticket };
});

// Borrar una compra registrada por error: se restan esas unidades del stock.
route('DELETE', '/api/admin/purchases/:id', async (ctx) => {
  requireAdmin(ctx);
  const row = db.prepare('SELECT * FROM purchases WHERE id = ?').get(Number(ctx.params.id));
  if (!row) throw new HttpError(404, 'Compra no encontrada');
  const rows = db.prepare('SELECT * FROM purchases WHERE ticket = ?').all(row.ticket);
  transaction(() => {
    const takeBack = db.prepare('UPDATE perfumes SET stock = MAX(0, stock - ?) WHERE id = ? AND stock IS NOT NULL');
    for (const r of rows) {
      if (r.perfume_id) takeBack.run(r.quantity, r.perfume_id);
      db.prepare('UPDATE lot_allocations SET purchase_id = NULL WHERE purchase_id = ?').run(r.id); // las ventas conservan su costo
      db.prepare('DELETE FROM purchases WHERE id = ?').run(r.id);
    }
    logActivity('compra borrada', `Se borró la compra del ${row.purchased_at}: ${linesText(rows, 'unit_cost')}`);
  });
  return { ok: true };
});

// ---- Bajas de stock (no son ventas): frascos abiertos para decants, probadores, dañados…
const WRITEOFF_REASONS = ['Abierto para decants', 'Probador', 'Dañado o vencido', 'Regalo o muestra', 'Otro'];

route('POST', '/api/admin/writeoffs', async (ctx) => {
  requireAdmin(ctx);
  const b = ctx.body;
  const list = Array.isArray(b.items) ? b.items : [];
  if (!list.length) throw new HttpError(400, 'Agrega al menos un perfume');
  if (list.length > 50) throw new HttpError(400, 'Demasiados perfumes en una sola baja');
  const reason = WRITEOFF_REASONS.includes(b.reason) ? b.reason : 'Abierto para decants';
  const note = text(b.note, 200);
  const day = validDay(b.written_at);
  const getPerfume = db.prepare('SELECT * FROM perfumes WHERE id = ?');
  const seen = new Set();
  const lines = list.map((it) => {
    const p = getPerfume.get(Number(it.perfume_id));
    if (!p) throw new HttpError(400, 'Elige el perfume en cada fila');
    if (seen.has(p.id)) throw new HttpError(400, `${p.name} está repetido: súmalo en la cantidad`);
    seen.add(p.id);
    const qty = Math.floor(Number(it.quantity));
    if (!Number.isFinite(qty) || qty < 1 || qty > 999) throw new HttpError(400, `Cantidad inválida para ${p.name}`);
    if (p.stock != null && p.stock < qty) throw new HttpError(409, `Solo hay ${Math.max(0, p.stock)} de ${p.name} en stock`);
    return { p, qty, label: [p.name, p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · ') };
  });
  const ticket = newToken().slice(0, 12);
  let cost = 0;
  let costKnown = true;
  transaction(() => {
    const take = db.prepare('UPDATE perfumes SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL');
    const insert = db.prepare(
      `INSERT INTO stock_writeoffs (ticket, perfume_id, perfume_name, brand, quantity, reason, written_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const setCost = db.prepare('UPDATE stock_writeoffs SET unit_cost = ? WHERE id = ?');
    for (const { p, qty, label } of lines) {
      take.run(qty, p.id);
      const { lastInsertRowid } = insert.run(ticket, p.id, label, p.brand || '', qty, note ? `${reason} · ${note}` : reason, day);
      const unit = consumeLots(p.id, qty, 'baja', Number(lastInsertRowid)); // el costo real sale de sus lotes de compra
      const lineCost = allocTotal('baja', Number(lastInsertRowid));
      if (unit != null && lineCost != null) { setCost.run(unit, lastInsertRowid); cost += lineCost; } else costKnown = false;
    }
    logActivity('baja de stock', `${reason} (${day}): ${lines.map((l) => `${l.qty} × ${l.label}`).join(', ')}${note ? ` · ${note}` : ''}`, costKnown ? round2(cost) : null);
  });
  return { ok: true, ticket, cost: costKnown ? round2(cost) : null };
});

// Deshacer una baja hecha por error: las unidades vuelven al stock y a sus lotes de compra.
route('DELETE', '/api/admin/writeoffs/:id', async (ctx) => {
  requireAdmin(ctx);
  const row = db.prepare('SELECT * FROM stock_writeoffs WHERE id = ?').get(Number(ctx.params.id));
  if (!row) throw new HttpError(404, 'Baja no encontrada');
  const rows = db.prepare('SELECT * FROM stock_writeoffs WHERE ticket = ?').all(row.ticket);
  transaction(() => {
    const give = db.prepare('UPDATE perfumes SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
    for (const r of rows) {
      if (r.perfume_id) give.run(r.quantity, r.perfume_id);
      releaseLots('baja', r.id);
      db.prepare('DELETE FROM stock_writeoffs WHERE id = ?').run(r.id);
    }
    logActivity('baja deshecha', `Se deshizo la baja del ${row.written_at}: ${rows.map((r) => `${r.quantity} × ${r.perfume_name}`).join(', ')} (volvieron al stock)`);
  });
  return { ok: true };
});

// ---- Actualizar precios desde un archivo (lista de un proveedor) ----
// Cada línea: { id, brand, name, cost?, suggested_price? }. Solo cambia el precio de compra y el de venta.
// Si la marca o el nombre no coinciden con el perfume de ese id, la línea se salta (por seguridad).
const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
function priceChanges(body) {
  const list = Array.isArray(body.items) ? body.items.slice(0, 1000) : [];
  if (!list.length) throw new HttpError(400, 'El archivo no tiene perfumes');
  const keep = body.discount_mode !== 'remove';
  const get = db.prepare('SELECT id, name, brand, size_ml, cost, suggested_price, discount_bs FROM perfumes WHERE id = ?');
  const rows = [];
  const skipped = [];
  for (const it of list) {
    const p = get.get(Number(it.id));
    if (!p) { skipped.push({ name: `${it.brand || ''} ${it.name || ''}`.trim(), reason: 'Ya no está en el catálogo' }); continue; }
    if (!sameText(p.name, it.name) || !sameText(p.brand, it.brand)) {
      skipped.push({ name: `${it.brand || ''} ${it.name || ''}`.trim(), reason: `No coincide con el perfume #${p.id} (${p.brand} ${p.name})` });
      continue;
    }
    const cost = it.cost === undefined || it.cost === null || it.cost === '' ? p.cost : money(it.cost);
    const price = it.suggested_price === undefined || it.suggested_price === null || it.suggested_price === '' ? p.suggested_price : money(it.suggested_price);
    if (!(price > 0) || cost < 0) { skipped.push({ name: `${p.brand} ${p.name}`, reason: 'Precio inválido' }); continue; }
    let discount = keep ? (p.discount_bs || 0) : 0;
    let note = '';
    if (discount >= price) { discount = 0; note = 'El descuento era mayor que el precio nuevo: se quita'; }
    if (cost === p.cost && price === p.suggested_price && discount === (p.discount_bs || 0)) continue; // sin cambios
    rows.push({ id: p.id, brand: p.brand, name: p.name, size_ml: p.size_ml,
      old_cost: p.cost, new_cost: cost, old_price: p.suggested_price, new_price: price,
      old_discount: p.discount_bs || 0, new_discount: discount, note });
  }
  return { rows, skipped };
}

route('POST', '/api/admin/prices/preview', async (ctx) => {
  requireAdmin(ctx);
  return priceChanges(ctx.body);
});

route('POST', '/api/admin/prices/apply', async (ctx) => {
  requireAdminPassword(ctx);
  const { rows, skipped } = priceChanges(ctx.body);
  if (!rows.length) throw new HttpError(400, 'No hay cambios para guardar');
  const source = text(ctx.body.source, 120) || 'archivo';
  transaction(() => {
    const upd = db.prepare('UPDATE perfumes SET cost = ?, suggested_price = ?, discount_bs = ? WHERE id = ?');
    for (const r of rows) upd.run(r.new_cost, r.new_price, r.new_discount, r.id);
    logActivity('precios', `Precios actualizados desde ${source}: ${rows.length} perfumes. ` +
      rows.map((r) => `${r.brand} ${r.name}: compra ${r.old_cost ?? '—'}→${r.new_cost ?? '—'}, venta ${r.old_price}→${r.new_price}${r.old_discount !== r.new_discount ? `, descuento ${r.old_discount}→${r.new_discount}` : ''}`).join(' · '));
  });
  return { updated: rows.length, skipped };
});

// Historial completo de ventas fuera de la página (por fechas y búsqueda), agrupado por venta.
route('GET', '/api/admin/manual-sales', async (ctx) => {
  requireAdmin(ctx);
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = isDay(ctx.query.get('from')) ? ctx.query.get('from') : '0000-01-01';
  const to = isDay(ctx.query.get('to')) ? ctx.query.get('to') : '9999-12-31';
  const q = `%${text(ctx.query.get('q'), 80).toLowerCase()}%`;
  const rows = db.prepare(
    `SELECT * FROM manual_sales WHERE sold_at BETWEEN ? AND ?
       AND (? = '%%' OR lower(perfume_name || ' ' || COALESCE(brand, '') || ' ' || COALESCE(note, '')) LIKE ?)
     ORDER BY sold_at DESC, id DESC LIMIT 2000`
  ).all(from, to, q, q);
  const map = new Map();
  for (const r of rows) {
    const key = r.ticket || `id${r.id}`;
    if (!map.has(key)) map.set(key, { id: r.id, date: r.sold_at, note: r.note || '', lines: [] });
    map.get(key).lines.push(r);
  }
  return { sales: [...map.values()] };
});

// Todas las ventas (página + fuera de la página) por rango de fechas, para verlas en el panel.
route('GET', '/api/admin/sales', async (ctx) => {
  requireAdmin(ctx);
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = isDay(ctx.query.get('from')) ? ctx.query.get('from') : '0000-01-01';
  const to = isDay(ctx.query.get('to')) ? ctx.query.get('to') : '9999-12-31';
  const q = text(ctx.query.get('q'), 80).toLowerCase();
  const sales = [];
  const orders = db.prepare(
    `SELECT o.id, datetime(o.created_at, 'localtime') AS at, o.client_name, o.client_phone, o.status, o.payment_status,
            o.source, COALESCE(u.name, o.legacy_vendor) AS vendor_name
     FROM orders o LEFT JOIN users u ON u.id = o.vendor_id
     WHERE o.status != 'cancelado' AND date(o.created_at, 'localtime') BETWEEN ? AND ? ORDER BY o.created_at DESC`
  ).all(from, to);
  const items = db.prepare(
    `SELECT i.id, i.perfume_name AS name, i.quantity AS qty, i.unit_price AS price, COALESCE(i.unit_cost, p.cost) AS cost
     FROM order_items i LEFT JOIN perfumes p ON p.id = i.perfume_id WHERE i.order_id = ?`
  );
  for (const o of orders) {
    sales.push({
      kind: 'web', id: o.id, date: o.at.slice(0, 10), time: o.at.slice(11, 16),
      ref: `Pedido #${o.id}`, who: [o.client_name, o.client_phone].filter(Boolean).join(' · '),
      channel: o.source === 'cliente' ? 'Página' : `Página · ${o.vendor_name || 'vendedor'}`,
      status: STATUS_NAMES[o.status] || o.status, paid: o.payment_status === 'pagado', lines: items.all(o.id),
    });
  }
  const manual = db.prepare(
    `SELECT m.id, m.ticket, m.sold_at, m.note, m.perfume_name AS name, m.quantity AS qty, m.unit_price AS price,
            COALESCE(m.unit_cost, p.cost) AS cost
     FROM manual_sales m LEFT JOIN perfumes p ON p.id = m.perfume_id
     WHERE m.sold_at BETWEEN ? AND ? ORDER BY m.sold_at DESC, m.id DESC`
  ).all(from, to);
  const tickets = new Map();
  for (const m of manual) {
    const key = m.ticket || `id${m.id}`;
    if (!tickets.has(key)) {
      const sale = { kind: 'manual', id: m.id, date: m.sold_at, time: '', ref: 'Venta directa', who: m.note || '', channel: 'Fuera de la página', status: 'Vendido', paid: true, lines: [] };
      tickets.set(key, sale);
      sales.push(sale);
    }
    tickets.get(key).lines.push({ id: m.id, name: m.name, qty: m.qty, price: m.price, cost: m.cost });
  }
  const list = sales
    .filter((x) => !q || `${x.who} ${x.ref} ${x.lines.map((l) => l.name).join(' ')}`.toLowerCase().includes(q))
    .sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  return { sales: list };
});

route('GET', '/api/admin/activity', async (ctx) => {
  requireAdmin(ctx);
  return { activity: db.prepare(`SELECT id, datetime(at, 'localtime') AS at, action, detail, amount FROM activity ORDER BY id DESC LIMIT 300`).all() };
});

// ---- Sorteo con códigos

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O ni 1/I para que no se confundan
function newRaffleCode() {
  const pick = () => Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  for (;;) {
    const code = `DS-${pick()}-${pick()}`;
    if (!db.prepare('SELECT 1 FROM raffle_codes WHERE code = ?').get(code)) return code;
  }
}
const cleanCode = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^DS/, '');
const formatCode = (raw) => (raw.length === 8 ? `DS-${raw.slice(0, 4)}-${raw.slice(4)}` : '');
const rafflePrizes = () => getSettings().raffle_prizes.split('|').filter(Boolean);
// Ganadores para mostrar en público: nombre corto y celular oculto.
function publicWinners() {
  return db.prepare('SELECT code, name, phone, winner_rank, prize FROM raffle_codes WHERE winner_rank IS NOT NULL ORDER BY winner_rank').all()
    .map((w) => {
      const [first, last] = String(w.name || '').trim().split(/\s+/);
      return {
        rank: w.winner_rank, prize: w.prize,
        name: [first, last ? `${last[0]}.` : ''].filter(Boolean).join(' '),
        phone: w.phone ? `•••• ${String(w.phone).replace(/\D/g, '').slice(-3)}` : '',
        code: `${w.code.slice(0, 3)}••••${w.code.slice(7)}`,
      };
    });
}

route('GET', '/api/raffle', async () => {
  const s = getSettings();
  return { on: s.raffle_on === '1', date: s.raffle_date, prizes: rafflePrizes(), winners: publicWinners() };
});

route('POST', '/api/raffle/register', async (ctx) => {
  const rs = getSettings();
  if (rs.raffle_on !== '1') throw new HttpError(400, 'El sorteo no está activo');
  if (Date.now() > new Date(`${rs.raffle_date}:00-04:00`).getTime() + 4 * 3600000) throw new HttpError(400, 'El sorteo ya terminó');
  const ipKey = `raffle:${clientIp(ctx.req)}`;
  // Contra quien intente adivinar códigos: máximo 12 intentos fallidos cada 15 minutos.
  if (tooMany(ipKey, 12, 15 * MINUTE)) throw new HttpError(429, 'Demasiados intentos. Espera 15 minutos.');
  const b = ctx.body;
  const name = text(b.name, 120);
  const phone = text(b.phone, 40);
  if (!name) throw new HttpError(400, 'Escribe tu nombre completo');
  if (phone.replace(/\D/g, '').length < 7) throw new HttpError(400, 'Escribe tu número de celular');
  const code = formatCode(cleanCode(b.code));
  const row = code && db.prepare('SELECT * FROM raffle_codes WHERE code = ?').get(code);
  if (!row) {
    countHit(ipKey, 15 * MINUTE);
    throw new HttpError(404, 'Ese código no existe. Revísalo e intenta de nuevo.');
  }
  if (row.registered_at) throw new HttpError(409, 'Este código ya fue registrado');
  if (db.prepare('SELECT 1 FROM raffle_codes WHERE winner_rank IS NOT NULL').get()) throw new HttpError(400, 'El sorteo ya se realizó');
  db.prepare(`UPDATE raffle_codes SET registered_at = datetime('now'), name = ?, phone = ?, ci = ? WHERE id = ?`)
    .run(name, phone, text(b.ci, 30) || null, row.id);
  const mine = db.prepare('SELECT COUNT(*) AS n FROM raffle_codes WHERE registered_at IS NOT NULL AND phone = ?').get(phone).n;
  logActivity('sorteo', `Código ${code} registrado por ${name} (${phone})`);
  return { ok: true, code, chances: mine };
});

route('GET', '/api/admin/raffle', async (ctx) => {
  requireAdmin(ctx);
  const codes = db.prepare(
    `SELECT c.*, datetime(c.created_at, 'localtime') AS created_local, datetime(c.registered_at, 'localtime') AS registered_local,
            o.client_name AS order_client
     FROM raffle_codes c LEFT JOIN orders o ON o.id = c.order_id ORDER BY c.id DESC`
  ).all();
  return { codes, prizes: rafflePrizes(), settings: getSettings() };
});

// Generar códigos: uno o varios (por ejemplo, uno por cada compra), opcionalmente ligado a un pedido.
route('POST', '/api/admin/raffle/codes', async (ctx) => {
  requireAdmin(ctx);
  const count = Math.min(200, Math.max(1, Math.floor(Number(ctx.body.count)) || 1));
  const orderId = Number(ctx.body.order_id) || null;
  const note = text(ctx.body.note, 160) || null;
  if (orderId && !db.prepare('SELECT 1 FROM orders WHERE id = ?').get(orderId)) throw new HttpError(404, 'Pedido no encontrado');
  const codes = transaction(() => Array.from({ length: count }, () => {
    const code = newRaffleCode();
    db.prepare('INSERT INTO raffle_codes (code, note, order_id) VALUES (?, ?, ?)').run(code, note, orderId);
    return code;
  }));
  logActivity('sorteo', `Se generaron ${count} código(s)${orderId ? ` para el pedido #${orderId}` : ''}${note ? ` · ${note}` : ''}`);
  return { codes };
});

route('DELETE', '/api/admin/raffle/codes/:id', async (ctx) => {
  requireAdmin(ctx);
  const row = db.prepare('SELECT * FROM raffle_codes WHERE id = ?').get(Number(ctx.params.id));
  if (!row) throw new HttpError(404, 'Código no encontrado');
  if (row.registered_at) requireAdminPassword(ctx); // borrar un código ya registrado pide contraseña
  db.prepare('DELETE FROM raffle_codes WHERE id = ?').run(row.id);
  logActivity('sorteo', `Se borró el código ${row.code}${row.name ? ` (registrado por ${row.name})` : ''}`);
  return { ok: true };
});

// Elige al azar un ganador por premio entre los códigos registrados (una persona gana una sola vez).
// La usan el sorteo real y la prueba, así la prueba es exactamente igual al sorteo del día.
const personKey = (c) => String(c.phone || '').replace(/\D/g, '') || `code:${c.code}`;
function pickWinners() {
  const prizes = rafflePrizes();
  if (!prizes.length) throw new HttpError(400, 'Pon al menos un premio en la configuración del sorteo');
  const pool = db.prepare('SELECT * FROM raffle_codes WHERE registered_at IS NOT NULL').all();
  const people = new Set(pool.map(personKey));
  if (people.size < prizes.length) throw new HttpError(400, `Se necesitan al menos ${prizes.length} personas registradas (hay ${people.size})`);
  const used = new Set();
  const winners = prizes.map((prize, i) => {
    const options = pool.filter((c) => !used.has(personKey(c)));
    const pick = options[crypto.randomInt(options.length)]; // cada código registrado es una oportunidad
    used.add(personKey(pick));
    return { id: pick.id, rank: i + 1, prize, code: pick.code, name: pick.name, phone: pick.phone, ci: pick.ci,
      inPlay: options.length };
  });
  return { winners, codes: pool.length, people: people.size, pool: pool.map((c) => c.code) };
}

route('POST', '/api/admin/raffle/draw', async (ctx) => {
  requireAdminPassword(ctx);
  if (db.prepare('SELECT 1 FROM raffle_codes WHERE winner_rank IS NOT NULL').get()) throw new HttpError(400, 'El sorteo ya se realizó');
  const result = pickWinners();
  transaction(() => {
    for (const w of result.winners) {
      db.prepare(`UPDATE raffle_codes SET winner_rank = ?, prize = ?, won_at = datetime('now') WHERE id = ?`).run(w.rank, w.prize, w.id);
    }
    logActivity('sorteo', `Sorteo realizado: ${result.winners.map((w) => `${w.prize} → ${w.name} (${w.code})`).join(' · ')}`);
  });
  return result;
});

// Prueba del sorteo: mismos códigos y misma forma de elegir, pero NO guarda nada ni publica ganadores.
route('POST', '/api/admin/raffle/test', async (ctx) => {
  requireAdmin(ctx);
  return { ...pickWinners(), test: true };
});

// Deshacer el sorteo (por ejemplo, si se hizo de prueba).
route('POST', '/api/admin/raffle/reset', async (ctx) => {
  requireAdminPassword(ctx);
  db.prepare('UPDATE raffle_codes SET winner_rank = NULL, prize = NULL, won_at = NULL').run();
  logActivity('sorteo', 'Se anuló el resultado del sorteo');
  return { ok: true };
});

// ---- Visitas (estadísticas propias de la página)

const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp\/|telegrambot|discordbot|headless|lighthouse|curl|wget|python|node-fetch/i;
const PAGE_KEYS = ['#/', '#/catalogo', '#/carrito', '#/mis-pedidos', '#/pedido', '#/sorteo', '#/login'];
const SOURCE_NAMES = { instagram: 'Instagram', ig: 'Instagram', facebook: 'Facebook', fb: 'Facebook', tiktok: 'TikTok', tt: 'TikTok',
  whatsapp: 'WhatsApp', wa: 'WhatsApp', estados: 'Estados de WhatsApp', google: 'Google', qr: 'Código QR', x: 'X (Twitter)' };

// ¿De dónde vino? 1) el link con ?ref=… 2) la página anterior 3) la app desde la que se abrió (Instagram, TikTok…).
function visitSource(ref, referrer, ua) {
  const r = String(ref || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 30);
  if (r) return SOURCE_NAMES[r] || r.charAt(0).toUpperCase() + r.slice(1);
  let host = '';
  try { host = new URL(referrer).hostname.replace(/^www\./, ''); } catch { /* sin página anterior */ }
  if (/instagram/.test(host) || /Instagram/.test(ua)) return 'Instagram';
  if (/facebook|fb\.me|fb\.com/.test(host) || /FBAN|FBAV|FB_IAB/.test(ua)) return 'Facebook';
  if (/tiktok/.test(host) || /musical_ly|BytedanceWebview|TikTok/i.test(ua)) return 'TikTok';
  if (/whatsapp|wa\.me/.test(host)) return 'WhatsApp';
  if (/google\./.test(host)) return 'Google';
  if (/t\.co$|twitter|x\.com/.test(host)) return 'X (Twitter)';
  if (host && !/distintoscz|railway\.app|localhost/.test(host)) return host;
  return 'Directo';
}

route('POST', '/api/track', async (ctx) => {
  const ua = String(ctx.req.headers['user-agent'] || '');
  if (BOT_UA.test(ua) || ctx.user?.role === 'admin') return { ok: true }; // no se cuentan robots ni al administrador
  if (tooMany(`track:${clientIp(ctx.req)}`, 400, 60 * MINUTE)) return { ok: true };
  countHit(`track:${clientIp(ctx.req)}`, 60 * MINUTE);
  const b = ctx.body || {};
  const id = (v) => String(v || '').replace(/[^a-z0-9-]/gi, '').slice(0, 40);
  const visitor = id(b.visitor);
  const session = id(b.session);
  if (!visitor || !session) return { ok: true };
  const kind = b.kind === 'cart' ? 'cart' : 'view';
  const rawPath = String(b.path || '#/').split('?')[0];
  const path = PAGE_KEYS.find((k) => k !== '#/' && rawPath.startsWith(k)) || '#/';
  // La fuente se guarda la primera vez de cada sesión; las demás páginas de esa sesión la heredan.
  const first = db.prepare('SELECT source FROM visits WHERE session = ? ORDER BY id LIMIT 1').get(session);
  const source = first ? first.source : visitSource(b.ref, b.referrer, ua);
  const device = /iPad|Tablet/i.test(ua) ? 'Tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'Celular' : 'Computadora';
  db.prepare(`INSERT INTO visits (day, kind, visitor, session, path, source, device, is_new)
              VALUES (date('now', 'localtime'), ?, ?, ?, ?, ?, ?, ?)`)
    .run(kind, visitor, session, path, source, device, b.new ? 1 : 0);
  return { ok: true };
});

route('GET', '/api/admin/analytics', async (ctx) => {
  requireAdmin(ctx);
  const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const today = db.prepare("SELECT date('now', 'localtime') AS d").get().d;
  const from = isDay(ctx.query.get('from')) ? ctx.query.get('from') : today;
  const to = isDay(ctx.query.get('to')) ? ctx.query.get('to') : today;
  const one = (sql, ...p) => Object.values(db.prepare(sql).get(...p) || { v: 0 })[0] || 0;
  const R = 'day BETWEEN ? AND ?';
  const totals = {
    visitors: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE kind = 'view' AND ${R}`, from, to),
    newVisitors: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE kind = 'view' AND is_new = 1 AND ${R}`, from, to),
    sessions: one(`SELECT COUNT(DISTINCT session) FROM visits WHERE kind = 'view' AND ${R}`, from, to),
    views: one(`SELECT COUNT(*) FROM visits WHERE kind = 'view' AND ${R}`, from, to),
    catalogVisitors: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE kind = 'view' AND path = '#/catalogo' AND ${R}`, from, to),
    cartVisitors: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE kind = 'cart' AND ${R}`, from, to),
    orders: one(`SELECT COUNT(*) FROM orders WHERE source = 'cliente' AND date(created_at, 'localtime') BETWEEN ? AND ?`, from, to),
    live: one(`SELECT COUNT(DISTINCT visitor) FROM visits WHERE at >= datetime('now', '-5 minutes')`),
  };
  const byDay = db.prepare(
    `SELECT day, COUNT(DISTINCT visitor) AS visitors, SUM(kind = 'view') AS views FROM visits WHERE ${R} GROUP BY day ORDER BY day`
  ).all(from, to);
  const pages = db.prepare(
    `SELECT path, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM visits WHERE kind = 'view' AND ${R} GROUP BY path ORDER BY visitors DESC`
  ).all(from, to);
  const sources = db.prepare(
    `SELECT source, COUNT(DISTINCT session) AS sessions, COUNT(DISTINCT visitor) AS visitors FROM visits WHERE kind = 'view' AND ${R}
     GROUP BY source ORDER BY visitors DESC`
  ).all(from, to);
  const devices = db.prepare(
    `SELECT device, COUNT(DISTINCT visitor) AS visitors FROM visits WHERE kind = 'view' AND ${R} GROUP BY device ORDER BY visitors DESC`
  ).all(from, to);
  const hours = db.prepare(
    `SELECT CAST(strftime('%H', at, 'localtime') AS INTEGER) AS h, COUNT(DISTINCT visitor) AS visitors FROM visits
     WHERE kind = 'view' AND ${R} GROUP BY h ORDER BY h`
  ).all(from, to);
  return { from, to, totals, byDay, pages, sources, devices, hours };
});

const STATUS_NAMES = { pendiente: 'Pendiente', confirmado: 'Confirmado', preparando: 'En preparación', enviado: 'Enviado', entregado: 'Entregado', cancelado: 'Cancelado' };
const DELIVERY_NAMES = { recojo: 'Recojo en tienda', domicilio: 'Envío a domicilio', envio: 'Envío a otra ciudad' };
const round2 = (n) => Math.round(n * 100) / 100;

route('GET', '/api/admin/report', async (ctx) => {
  requireAdmin(ctx);
  const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = ctx.query.get('from');
  const to = ctx.query.get('to');
  if (!isDate(from) || !isDate(to)) throw new HttpError(400, 'Elige la fecha de inicio y de fin');
  if (from > to) throw new HttpError(400, 'La fecha de inicio debe ser antes de la fecha de fin');

  const perfumeInfo = new Map(db.prepare('SELECT id, name, brand, size_ml, category, cost, store_price, suggested_price FROM perfumes').all().map((p) => [p.id, p]));
  // Última compra del perfume hasta la fecha de la venta (fecha, precio y proveedor).
  const lotsOf = db.prepare(
    `SELECT a.qty, a.unit_cost, pu.purchased_at, pu.supplier FROM lot_allocations a
     LEFT JOIN purchases pu ON pu.id = a.purchase_id WHERE a.source = ? AND a.source_id = ? ORDER BY pu.purchased_at, a.id`
  );
  const lastBuy = db.prepare(
    `SELECT purchased_at, unit_cost, supplier FROM purchases
     WHERE perfume_id = ? AND purchased_at <= ? ORDER BY purchased_at DESC, id DESC LIMIT 1`
  );

  // Ventas en la página (sin pedidos cancelados). El costo es el registrado al vender o, si no había, el actual.
  const web = db.prepare(
    `SELECT o.id AS order_id, datetime(o.created_at, 'localtime') AS created, o.client_name, o.client_phone, o.source, o.status,
            o.payment_status, o.delivery_method, o.delivery_city, u.name AS vendor_name, o.legacy_vendor,
            i.id AS item_id, i.perfume_name, i.perfume_id, i.quantity, i.unit_price, i.unit_commission,
            COALESCE(i.unit_cost, p.cost) AS unit_cost
     FROM order_items i
     JOIN orders o ON o.id = i.order_id
     LEFT JOIN users u ON u.id = o.vendor_id
     LEFT JOIN perfumes p ON p.id = i.perfume_id
     WHERE o.status != 'cancelado' AND date(o.created_at, 'localtime') BETWEEN ? AND ?
     ORDER BY o.created_at, o.id, i.id`
  ).all(from, to).map((l) => ({
    ...l,
    src: 'item',
    src_id: l.item_id,
    ref: `Pedido #${l.order_id}`,
    channel: l.source === 'cliente' ? 'Página (cliente)' : 'Página (vendedor)',
    vendor: l.source === 'cliente' ? '' : l.vendor_name || l.legacy_vendor || '—',
    who: [l.client_name, l.client_phone].filter(Boolean).join(' · '),
    status: STATUS_NAMES[l.status] || l.status,
    pay: l.payment_status === 'pagado' ? 'Pagado' : 'Pendiente',
    delivery: [DELIVERY_NAMES[l.delivery_method], l.delivery_method === 'envio' ? l.delivery_city : ''].filter(Boolean).join(' · '),
  }));

  // Ventas fuera de la página (sin comisión).
  const outside = db.prepare(
    `SELECT m.*, COALESCE(m.unit_cost, p.cost) AS cost_now FROM manual_sales m LEFT JOIN perfumes p ON p.id = m.perfume_id
     WHERE m.sold_at BETWEEN ? AND ? ORDER BY m.sold_at, m.id`
  ).all(from, to);
  const tickets = new Map();
  const outsideLines = outside.map((m) => {
    const key = m.ticket || `id${m.id}`;
    if (!tickets.has(key)) tickets.set(key, tickets.size + 1);
    return {
      order_id: null, created: `${m.sold_at} `, ref: `Venta directa ${tickets.get(key)}`, channel: 'Fuera de la página', vendor: '',
      who: m.note || '', perfume_name: m.perfume_name, perfume_id: m.perfume_id, quantity: m.quantity, unit_price: m.unit_price,
      unit_commission: 0, unit_cost: m.cost_now, status: 'Vendido', pay: 'Pagado', delivery: '', src: 'manual', src_id: m.id,
    };
  });

  const lines = [...web, ...outsideLines].sort((a, b) => a.created.localeCompare(b.created));
  // Costo exacto según los lotes (sin redondeos del promedio guardado).
  for (const l of lines) {
    const al = lotsOf.all(l.src, l.src_id);
    const q = al.reduce((n, x) => n + x.qty, 0);
    if (q === l.quantity && al.every((x) => x.unit_cost != null)) l.unit_cost = al.reduce((n, x) => n + x.qty * x.unit_cost, 0) / l.quantity;
  }
  const fmtDate = (d) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '');
  const detail = lines.map((l) => {
    const info = perfumeInfo.get(l.perfume_id) || {};
    // Lotes de los que salieron las unidades (fecha, precio y proveedor de cada compra).
    const allocs = lotsOf.all(l.src, l.src_id);
    const fromLots = allocs.filter((a) => a.purchased_at);
    const buy = fromLots.length
      ? {
        purchased_at: null,
        text: fromLots.map((a) => `${fmtDate(a.purchased_at)} (${a.qty} a Bs ${Number(a.unit_cost).toFixed(2)})`).join(' + ')
          + (allocs.length > fromLots.length ? ' + sin compra registrada' : ''),
        supplier: [...new Set(fromLots.map((a) => a.supplier).filter(Boolean))].join(', '),
      }
      : (l.perfume_id ? lastBuy.get(l.perfume_id, l.created.slice(0, 10)) : null);
    const sale = l.unit_price * l.quantity;
    const cost = l.unit_cost == null ? null : l.unit_cost * l.quantity;
    const commission = l.unit_commission * l.quantity;
    const profit = cost == null ? null : round2(sale - cost - commission);
    return [
      fmtDate(l.created), l.created.slice(11, 16), l.ref, l.channel, l.vendor, l.who,
      info.name || l.perfume_name, info.brand || '', info.size_ml || null, info.category || '',
      l.quantity, l.unit_cost, buy ? (buy.text || fmtDate(buy.purchased_at)) : '', buy?.supplier || '',
      l.unit_price, round2(sale), cost == null ? null : round2(cost), round2(commission), profit,
      profit == null || !sale ? null : profit / sale, l.status, l.pay, l.delivery,
    ];
  });

  const byPerfume = new Map();
  for (const l of lines) {
    const key = l.perfume_id ?? l.perfume_name;
    const info = perfumeInfo.get(l.perfume_id) || {};
    const row = byPerfume.get(key) || { name: info.name || l.perfume_name, brand: info.brand || '', size: info.size_ml || null, webUnits: 0, outUnits: 0, sales: 0, cost: 0, commission: 0, missingCost: false };
    if (l.order_id == null) row.outUnits += l.quantity; else row.webUnits += l.quantity;
    row.sales += l.unit_price * l.quantity;
    row.commission += l.unit_commission * l.quantity;
    if (l.unit_cost == null) row.missingCost = true; else row.cost += l.unit_cost * l.quantity;
    byPerfume.set(key, row);
  }
  const perfumeRows = [...byPerfume.values()].sort((a, b) => b.sales - a.sales).map((r) => {
    const units = r.webUnits + r.outUnits;
    const profit = r.sales - r.cost - r.commission;
    return [r.name, r.brand, r.size, r.webUnits, r.outUnits, units,
      r.missingCost ? null : round2(r.cost / units), round2(r.sales / units),
      round2(r.sales), r.missingCost ? null : round2(r.cost), round2(r.commission),
      r.missingCost ? null : round2(profit), r.missingCost || !r.sales ? null : profit / r.sales];
  });

  // Compras de mercadería del periodo.
  const buys = db.prepare('SELECT * FROM purchases WHERE purchased_at BETWEEN ? AND ? ORDER BY purchased_at, id').all(from, to);
  const buyRows = buys.map((b) => {
    const info = perfumeInfo.get(b.perfume_id) || {};
    return [fmtDate(b.purchased_at), info.name || b.perfume_name, info.brand || b.brand || '', info.size_ml || null,
      b.quantity, b.unit_cost, round2(b.quantity * b.unit_cost), b.supplier || ''];
  });

  const sumOf = (list, f) => round2(list.reduce((n, l) => n + f(l), 0));
  const part = (list) => ({
    units: sumOf(list, (l) => l.quantity),
    sales: sumOf(list, (l) => l.unit_price * l.quantity),
    cost: sumOf(list, (l) => (l.unit_cost ?? 0) * l.quantity),
    commission: sumOf(list, (l) => l.unit_commission * l.quantity),
  });
  const w = part(web);
  const o = part(outsideLines);
  const t = { units: w.units + o.units, sales: round2(w.sales + o.sales), cost: round2(w.cost + o.cost), commission: w.commission };
  // La ganancia solo se calcula con las ventas cuyo precio de compra se conoce.
  const known = lines.filter((l) => l.unit_cost != null);
  t.profit = sumOf(known, (l) => (l.unit_price - l.unit_cost - l.unit_commission) * l.quantity);
  t.knownSales = sumOf(known, (l) => l.unit_price * l.quantity);
  const bought = { units: buys.reduce((n, b) => n + b.quantity, 0), total: sumOf(buys, (b) => b.quantity * b.unit_cost) };
  const orders = new Set(web.map((l) => l.order_id)).size;
  const missing = lines.some((l) => l.unit_cost == null);

  const openLots = db.prepare('SELECT remaining, unit_cost, purchased_at FROM purchases WHERE perfume_id = ? AND remaining > 0 ORDER BY purchased_at, id');
  const inventory = db.prepare(
    `SELECT p.*, (SELECT purchased_at FROM purchases WHERE perfume_id = p.id ORDER BY purchased_at DESC, id DESC LIMIT 1) AS last_buy,
            (SELECT supplier FROM purchases WHERE perfume_id = p.id ORDER BY purchased_at DESC, id DESC LIMIT 1) AS last_supplier
     FROM perfumes p ORDER BY p.brand, p.name`
  ).all().map((p) => {
    const price = p.store_price ?? p.suggested_price;
    // Valor del stock según sus lotes (lo que no tiene lote, al precio de compra del perfume).
    const lots = openLots.all(p.id);
    const inLots = lots.reduce((n, l) => n + l.remaining, 0);
    const rest = Math.max(0, (p.stock || 0) - inLots);
    const stockCost = p.stock == null ? null : (rest && p.cost == null ? null : round2(lots.reduce((n, l) => n + l.remaining * l.unit_cost, 0) + rest * (p.cost || 0)));
    return [p.name, p.brand || '', p.size_ml || null, p.category || '', p.stock, p.cost, fmtDate(p.last_buy), p.last_supplier || '',
      lots.map((l) => `${l.remaining} a Bs ${Number(l.unit_cost).toFixed(2)} (${fmtDate(l.purchased_at)})`).join(' + '),
      p.store_price, p.suggested_price, p.cost == null ? null : round2(price - p.cost),
      stockCost, p.stock != null ? round2(Math.max(0, p.stock) * price) : null, p.active ? 'Publicado' : 'Oculto'];
  });

  // Bajas de stock (frascos abiertos para decants, etc.): salen del inventario pero no son ventas.
  const writeoffRows = db.prepare('SELECT * FROM stock_writeoffs WHERE written_at BETWEEN ? AND ? ORDER BY written_at, id').all(from, to)
    .map((w) => [fmtDate(w.written_at), w.perfume_name, w.brand || '', w.quantity, w.unit_cost, allocTotal('baja', w.id), w.reason]);
  const period = `Del ${fmtDate(from)} al ${fmtDate(to)}`;
  const { buildXlsx } = require('./src/xlsx');
  const body = buildXlsx([
    {
      name: 'Resumen',
      title: ['Distinto SCZ · Reporte de ventas', period, `Generado: ${new Date().toLocaleString('es-BO')}`],
      columns: [{ header: 'Concepto', width: 46 }, { header: 'Valor', width: 20, type: 'money' }],
      rows: [
        ['Pedidos en la página (sin cancelados)', { v: orders, t: 'int' }],
        ['Ventas fuera de la página (tickets)', { v: tickets.size, t: 'int' }],
        ['Unidades vendidas en la página', { v: w.units, t: 'int' }],
        ['Unidades vendidas fuera de la página', { v: o.units, t: 'int' }],
        ['Ventas en la página', w.sales],
        ['Ventas fuera de la página', o.sales],
        ['VENTAS TOTALES', t.sales],
        ['Costo de los perfumes vendidos', t.cost],
        ['Comisiones de vendedores', t.commission],
        ['GANANCIA NETA (ventas − costo − comisiones)', t.profit],
        ['Margen de ganancia', { v: t.knownSales ? t.profit / t.knownSales : null, t: 'percent' }],
        ['Compras de mercadería (unidades)', { v: bought.units, t: 'int' }],
        ['Compras de mercadería (Bs)', bought.total],
        ...(missing ? [['Nota: hay perfumes sin precio de compra; su ganancia no se pudo calcular.', null]] : []),
      ],
    },
    {
      name: 'Detalle de ventas',
      title: ['Detalle de ventas (cada perfume vendido)', period],
      columns: [
        { header: 'Fecha venta', width: 12 }, { header: 'Hora', width: 7 }, { header: 'Referencia', width: 16 },
        { header: 'Canal', width: 18 }, { header: 'Vendedor', width: 18 }, { header: 'Cliente / nota', width: 26 },
        { header: 'Perfume', width: 28 }, { header: 'Marca', width: 14 }, { header: 'ml', width: 6, type: 'int' },
        { header: 'Categoría', width: 11 }, { header: 'Cant.', width: 7, type: 'int' },
        { header: 'Costo c/u (según lote)', width: 18, type: 'money' }, { header: 'Lote(s): fecha de compra y precio', width: 34 },
        { header: 'Proveedor', width: 18 }, { header: 'Precio venta c/u', width: 16, type: 'money' },
        { header: 'Total venta', width: 14, type: 'money' }, { header: 'Costo total', width: 14, type: 'money' },
        { header: 'Comisión', width: 12, type: 'money' }, { header: 'Ganancia', width: 14, type: 'money' },
        { header: 'Margen', width: 9, type: 'percent' }, { header: 'Estado', width: 14 }, { header: 'Pago', width: 10 },
        { header: 'Entrega', width: 26 },
      ],
      rows: detail,
      totals: ['TOTAL', '', '', '', '', '', '', '', '', '', t.units, '', '', '', '', t.sales, t.cost, t.commission, t.profit, '', '', '', ''],
    },
    {
      name: 'Por perfume',
      title: ['Ventas por perfume', period],
      columns: [
        { header: 'Perfume', width: 30 }, { header: 'Marca', width: 14 }, { header: 'ml', width: 6, type: 'int' },
        { header: 'Unid. página', width: 12, type: 'int' }, { header: 'Unid. fuera', width: 11, type: 'int' },
        { header: 'Unid. total', width: 11, type: 'int' }, { header: 'Precio compra prom.', width: 18, type: 'money' },
        { header: 'Precio venta prom.', width: 17, type: 'money' }, { header: 'Ventas', width: 14, type: 'money' },
        { header: 'Costo', width: 14, type: 'money' }, { header: 'Comisiones', width: 13, type: 'money' },
        { header: 'Ganancia', width: 14, type: 'money' }, { header: 'Margen', width: 9, type: 'percent' },
      ],
      rows: perfumeRows,
      totals: ['TOTAL', '', '', w.units, o.units, t.units, '', '', t.sales, t.cost, t.commission, t.profit, ''],
    },
    {
      name: 'Compras',
      title: ['Compras de mercadería', period],
      columns: [
        { header: 'Fecha de compra', width: 15 }, { header: 'Perfume', width: 30 }, { header: 'Marca', width: 14 },
        { header: 'ml', width: 6, type: 'int' }, { header: 'Cantidad', width: 10, type: 'int' },
        { header: 'Precio compra c/u', width: 17, type: 'money' }, { header: 'Total compra', width: 15, type: 'money' },
        { header: 'Proveedor', width: 22 },
      ],
      rows: buyRows,
      totals: ['TOTAL', '', '', '', bought.units, '', bought.total, ''],
    },
    {
      name: 'Bajas',
      title: ['Bajas de stock que no son ventas (decants, probadores…)', period],
      columns: [
        { header: 'Fecha', width: 13 }, { header: 'Perfume', width: 30 }, { header: 'Marca', width: 14 },
        { header: 'Cantidad', width: 10, type: 'int' }, { header: 'Costo c/u', width: 13, type: 'money' },
        { header: 'Costo total', width: 14, type: 'money' }, { header: 'Motivo', width: 40 },
      ],
      rows: writeoffRows,
      totals: ['TOTAL', '', '', writeoffRows.reduce((n, r) => n + r[3], 0), '', round2(writeoffRows.reduce((n, r) => n + (r[5] || 0), 0)), ''],
    },
    {
      name: 'Movimientos',
      title: ['Registro de movimientos (ventas, devoluciones, compras y lo que se borró)', period],
      columns: [
        { header: 'Fecha y hora', width: 18 }, { header: 'Movimiento', width: 16 },
        { header: 'Detalle', width: 90 }, { header: 'Monto', width: 14, type: 'money' },
      ],
      rows: db.prepare(
        `SELECT datetime(at, 'localtime') AS at, action, detail, amount FROM activity
         WHERE date(at, 'localtime') BETWEEN ? AND ? ORDER BY id`
      ).all(from, to).map((a) => [fmtDate(a.at) + a.at.slice(10, 16), a.action, a.detail, a.amount]),
    },
    {
      name: 'Inventario',
      title: ['Inventario actual', `Al ${new Date().toLocaleDateString('es-BO')}`],
      columns: [
        { header: 'Perfume', width: 30 }, { header: 'Marca', width: 14 }, { header: 'ml', width: 6, type: 'int' },
        { header: 'Categoría', width: 11 }, { header: 'Stock', width: 8, type: 'int' },
        { header: 'Precio compra', width: 14, type: 'money' }, { header: 'Última compra', width: 14 },
        { header: 'Proveedor', width: 18 }, { header: 'Lotes en stock', width: 36 },
        { header: 'Mi precio venta', width: 15, type: 'money' }, { header: 'Precio en la página', width: 17, type: 'money' },
        { header: 'Ganancia por unidad (última compra)', width: 22, type: 'money' }, { header: 'Valor en stock (compra)', width: 21, type: 'money' },
        { header: 'Valor en stock (venta)', width: 20, type: 'money' }, { header: 'Estado', width: 10 },
      ],
      rows: inventory,
      totals: ['TOTAL', '', '', '', inventory.reduce((n, r) => n + (r[4] || 0), 0), '', '', '', '', '', '', '',
        round2(inventory.reduce((n, r) => n + (r[12] || 0), 0)), round2(inventory.reduce((n, r) => n + (r[13] || 0), 0)), ''],
    },
  ]);
  return { file: { body, name: `reporte-distinto-${from}-a-${to}.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } };
});

route('DELETE', '/api/admin/perfumes/:id', async (ctx) => {
  requireAdmin(ctx);
  const { changes } = db.prepare('DELETE FROM perfumes WHERE id = ?').run(Number(ctx.params.id));
  if (!changes) throw new HttpError(404, 'Perfume no encontrado');
  return { ok: true };
});

const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

function saveImage(dataUrl) {
  const match = /^data:(image\/[a-z]+);base64,(.+)$/.exec(String(dataUrl || ''));
  if (!match || !IMAGE_TYPES[match[1]]) throw new HttpError(400, 'Formato de imagen no soportado (JPG, PNG, WEBP o GIF)');
  const file = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${IMAGE_TYPES[match[1]]}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), Buffer.from(match[2], 'base64'));
  return `/uploads/${file}`;
}

route('POST', '/api/admin/upload', async (ctx) => {
  requireAdmin(ctx);
  return { url: saveImage(ctx.body.data) };
});


/* ---------------------------------------------------------------- combos */

const optKey = (perfumeId, ml) => `${Number(perfumeId)}:${ml ? Number(ml) : 0}`;
function comboOptions(c) {
  try {
    const list = JSON.parse(c.options || '[]');
    return Array.isArray(list) ? list.map((o) => ({ perfume_id: Number(o.perfume_id), ml: o.ml ? Number(o.ml) : null })) : [];
  } catch { return []; }
}
const comboLabel = (p, ml) => [p.brand, p.name, ml ? `Decant ${ml} ml` : p.size_ml ? `${p.size_ml} ml` : ''].filter(Boolean).join(' · ');

// Precio normal (el de hoy en el catálogo) de una opción, o null si hoy no se puede vender.
function optionPrice(p, ml, qty = 1) {
  if (!p || !p.active) return null;
  if (p.id && presaleLockedId(p.id)) return null; // preventa: precio oculto hasta la fecha
  if (ml) {
    const d = decantSizes(p).find((x) => x.ml === ml);
    return d ? d.price : null;
  }
  return canSell(p, qty) ? finalPrice(p) : null;
}

// Combo tal como lo ve el cliente.
function publicCombo(c, byId) {
  const options = comboOptions(c).map((o) => {
    const p = byId[o.perfume_id];
    const unit = optionPrice(p, o.ml);
    return p && {
      perfume_id: o.perfume_id, ml: o.ml, brand: p.brand, name: p.name, size_ml: p.size_ml, image: p.image,
      unit, available: unit != null,
    };
  }).filter(Boolean);
  const ok = options.filter((o) => o.available);
  const available = c.fixed
    ? options.length > 0 && ok.length === options.length
    : ok.length >= (c.allow_repeat ? 1 : c.pick);
  const regular = c.fixed && available ? round2(options.reduce((s, o) => s + o.unit, 0)) : null;
  return {
    id: c.id, name: c.name, description: c.description, image: c.image, price: c.price,
    fixed: Boolean(c.fixed), pick: c.fixed ? options.length : c.pick, allow_repeat: Boolean(c.allow_repeat),
    options, available,
    // "Antes" solo en combos fijos y solo si de verdad sale más caro por separado (precio real de hoy).
    regular: regular && regular > c.price ? regular : null,
  };
}

function perfumesById() {
  return Object.fromEntries(db.prepare('SELECT * FROM perfumes').all().map((p) => [p.id, p]));
}
function publicCombos() {
  const byId = perfumesById();
  return db.prepare('SELECT * FROM combos WHERE active = 1 ORDER BY id DESC').all()
    .map((c) => publicCombo(c, byId)).filter((c) => c.options.length);
}

// Líneas de pedido de un combo: el precio del combo se reparte entre sus perfumes
// en proporción a su precio normal (así los reportes y las devoluciones cuadran).
function comboLines(it, qty, getPerfume) {
  const c = db.prepare('SELECT * FROM combos WHERE id = ? AND active = 1').get(Number(it.combo_id));
  if (!c) throw new HttpError(400, 'Uno de los combos ya no está disponible');
  const options = comboOptions(c);
  const allowed = new Set(options.map((o) => optKey(o.perfume_id, o.ml)));
  const choices = c.fixed
    ? options
    : (Array.isArray(it.choices) ? it.choices : []).map((ch) => ({ perfume_id: Number(ch.perfume_id), ml: ch.ml || ch.decant_ml ? Number(ch.ml || ch.decant_ml) : null }));
  const pick = c.fixed ? options.length : c.pick;
  if (choices.length !== pick) throw new HttpError(400, `Elige ${pick} perfumes para el combo ${c.name}`);
  const keys = choices.map((ch) => optKey(ch.perfume_id, ch.ml));
  if (keys.some((k) => !allowed.has(k))) throw new HttpError(400, `Uno de los perfumes elegidos no es parte del combo ${c.name}`);
  if (!c.allow_repeat && new Set(keys).size !== keys.length) throw new HttpError(400, `En el combo ${c.name} no se puede repetir el mismo perfume`);

  const lines = choices.map((ch) => {
    const p = getPerfume.get(ch.perfume_id);
    if (!p) throw new HttpError(409, `Uno de los perfumes del combo ${c.name} ya no está disponible`);
    const sealedSame = choices.filter((x) => x.perfume_id === ch.perfume_id && !x.ml).length;
    const unit = optionPrice(p, ch.ml, qty * Math.max(1, sealedSame));
    if (unit == null) throw new HttpError(409, ch.ml ? `El decant de ${p.name} ya no está disponible` : noStock(p.name));
    const cost = ch.ml
      ? (p.cost != null && p.size_ml ? round2(p.cost * ch.ml / p.size_ml) : null)
      : p.cost ?? null;
    return { p, qty, unit, label: `Combo ${c.name} · ${comboLabel(p, ch.ml)}`, decantMl: ch.ml, cost, commission: 0 };
  });
  const sum = lines.reduce((s, l) => s + l.unit, 0);
  let left = c.price;
  lines.forEach((l, i) => {
    l.price = i === lines.length - 1 ? round2(left) : round2(sum > 0 ? c.price * l.unit / sum : c.price / lines.length);
    left -= l.price;
  });
  return lines;
}

// Datos de un combo que manda el administrador.
function comboFields(b) {
  const name = text(b.name, 120);
  if (!name) throw new HttpError(400, 'Ponle un nombre al combo');
  const price = money(b.price);
  if (!(price > 0)) throw new HttpError(400, 'Pon el precio del combo');
  const fixed = b.fixed === true || b.fixed === 1 || b.fixed === '1';
  const allowRepeat = !fixed && (b.allow_repeat === true || b.allow_repeat === 1 || b.allow_repeat === '1');
  const byId = perfumesById();
  const seen = new Set();
  const options = [];
  for (const o of (Array.isArray(b.options) ? b.options : []).slice(0, 40)) {
    const p = byId[Number(o.perfume_id)];
    if (!p) continue;
    const ml = o.ml ? Math.round(Number(o.ml) * 10) / 10 : null;
    if (ml && !decantSizes(p).some((d) => d.ml === ml)) throw new HttpError(400, `${p.name} no tiene decant de ${ml} ml activo`);
    const k = optKey(p.id, ml);
    if (seen.has(k)) continue;
    seen.add(k);
    options.push({ perfume_id: p.id, ml });
  }
  if (!options.length) throw new HttpError(400, 'Agrega al menos un perfume al combo');
  let pick = Math.floor(Number(b.pick));
  if (fixed) {
    if (options.length < 2) throw new HttpError(400, 'Un combo fijo necesita al menos 2 perfumes');
    pick = options.length;
  } else {
    if (!(pick >= 1 && pick <= 10)) throw new HttpError(400, 'Indica cuántos perfumes elige el cliente (de 1 a 10)');
    if (!allowRepeat && pick > options.length) throw new HttpError(400, `Para elegir ${pick} sin repetir, la lista necesita al menos ${pick} perfumes`);
  }
  const image = typeof b.image === 'string' && /^\/uploads\/[\w.-]+$/.test(b.image) ? b.image : null;
  const active = b.active === undefined ? 1 : (b.active === true || b.active === 1 || b.active === '1' ? 1 : 0);
  return [name, text(b.description, 500), image, price, fixed ? 1 : 0, pick, allowRepeat ? 1 : 0, JSON.stringify(options), active];
}

route('GET', '/api/admin/combos', async (ctx) => {
  requireAdmin(ctx);
  const byId = perfumesById();
  return {
    combos: db.prepare('SELECT * FROM combos ORDER BY active DESC, id DESC').all().map((c) => ({
      ...publicCombo(c, byId),
      active: Boolean(c.active),
      raw_options: comboOptions(c),
    })),
  };
});

route('POST', '/api/admin/combos', async (ctx) => {
  requireAdmin(ctx);
  const f = comboFields(ctx.body);
  const { lastInsertRowid } = db
    .prepare('INSERT INTO combos (name, description, image, price, fixed, pick, allow_repeat, options, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(...f);
  logActivity('Combo creado', `${f[0]} · ${f[3].toFixed(2)} Bs`, f[3]);
  return { id: lastInsertRowid };
});

route('PUT', '/api/admin/combos/:id', async (ctx) => {
  requireAdmin(ctx);
  const f = comboFields(ctx.body);
  const { changes } = db
    .prepare('UPDATE combos SET name = ?, description = ?, image = ?, price = ?, fixed = ?, pick = ?, allow_repeat = ?, options = ?, active = ? WHERE id = ?')
    .run(...f, Number(ctx.params.id));
  if (!changes) throw new HttpError(404, 'Combo no encontrado');
  logActivity('Combo editado', `${f[0]} · ${f[3].toFixed(2)} Bs${f[8] ? '' : ' (oculto)'}`, f[3]);
  return { ok: true };
});

route('PATCH', '/api/admin/combos/:id/active', async (ctx) => {
  requireAdmin(ctx);
  const { changes } = db.prepare('UPDATE combos SET active = ? WHERE id = ?').run(ctx.body.active ? 1 : 0, Number(ctx.params.id));
  if (!changes) throw new HttpError(404, 'Combo no encontrado');
  return { ok: true };
});

route('DELETE', '/api/admin/combos/:id', async (ctx) => {
  requireAdmin(ctx);
  const c = db.prepare('SELECT name FROM combos WHERE id = ?').get(Number(ctx.params.id));
  if (!c) throw new HttpError(404, 'Combo no encontrado');
  db.prepare('DELETE FROM combos WHERE id = ?').run(Number(ctx.params.id));
  logActivity('Combo eliminado', c.name);
  return { ok: true };
});

/* ---------------------------------------------------------- static files */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let base = PUBLIC_DIR;
  let rel = pathname;
  if (pathname.startsWith('/uploads/')) {
    base = UPLOAD_DIR;
    rel = pathname.slice('/uploads'.length);
  }
  const file = path.normalize(path.join(base, decodeURIComponent(rel)));
  if (!file.startsWith(base + path.sep)) return false;
  let target = file;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
  if (!fs.existsSync(target)) return false;
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    // La página, los estilos y el código se revisan siempre para que cada versión nueva se vea al instante.
    ...(['.html', '.js', '.css'].includes(ext) ? { 'Cache-Control': 'no-cache' } : {}),
  });
  fs.createReadStream(target).pipe(res);
  return true;
}

/* ---------------------------------------------------------------- server */

const server = http.createServer(async (req, res) => {
  // Protecciones estándar del navegador.
  res.setHeader('X-Content-Type-Options', 'nosniff'); // las fotos subidas no se pueden ejecutar como código
  res.setHeader('X-Frame-Options', 'DENY'); // nadie puede meter la página dentro de otra para engañar clics
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Método no permitido' });
    if (serveStatic(req, res, pathname)) return;
    if (!pathname.startsWith('/uploads/') && serveStatic(req, res, '/index.html')) return;
    res.writeHead(404);
    return res.end('No encontrado');
  }

  const extraHeaders = {};
  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      const ctx = {
        req,
        query: url.searchParams,
        params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])),
        body: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : {},
        user: getUser(req),
        setHeader: (k, v) => (extraHeaders[k] = v),
      };
      const data = await r.handler(ctx);
      if (data && data.file) {
        res.writeHead(200, {
          'Content-Type': data.file.type,
          'Content-Disposition': `attachment; filename="${data.file.name}"`,
          'Content-Length': data.file.body.length,
          'Cache-Control': 'no-store',
        });
        return res.end(data.file.body);
      }
      return send(res, 200, data, extraHeaders);
    }
    send(res, 404, { error: 'Ruta no encontrada' });
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: 'Error interno del servidor' });
  }
});

function openBrowser(url) {
  const { spawn } = require('node:child_process');
  const [cmd, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch { /* sin navegador disponible */ }
}

const SITE_URL = `http://localhost:${PORT}`;

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log('  La pagina ya esta encendida en otra ventana.');
    console.log(`  Abrela en el navegador: ${SITE_URL}`);
    if (process.env.SHARE) {
      console.log('');
      console.log('  Para crear el enlace publico, CIERRA la otra ventana negra');
      console.log('  y vuelve a abrir COMPARTIR.bat.');
    }
    console.log('');
    if (process.env.OPEN_BROWSER) openBrowser(SITE_URL);
    process.exitCode = 0;
    return;
  }
  throw err;
});

// Direcciones de esta computadora en la red Wi-Fi/local, para abrir la página desde el celular.
function lanAddresses() {
  const isPrivate = (ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  const ips = [];
  for (const list of Object.values(require('node:os').networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) ips.push(a.address);
    }
  }
  // Las redes de casa suelen ser 192.168.x.x; se muestran primero.
  return ips.sort((a, b) => Number(!a.startsWith('192.168.')) - Number(!b.startsWith('192.168.')));
}

server.listen(PORT, () => {
  const lan = lanAddresses();
  console.log('');
  console.log('  ============================================');
  console.log('   DISTINTO SCZ esta encendida');
  console.log(`   Abre en tu navegador: ${SITE_URL}`);
  console.log('');
  if (lan.length) {
    console.log('   Desde tu celular (conectado al mismo Wi-Fi):');
    for (const ip of lan) console.log(`     http://${ip}:${PORT}`);
    console.log('');
  }
  console.log('   NO cierres esta ventana mientras uses la pagina.');
  console.log('   Para apagarla, cierra esta ventana.');
  console.log('');
  console.log(`   Tus datos se guardan en: ${STORE_DIR}`);
  console.log('  ============================================');
  console.log('');
  if (process.env.OPEN_BROWSER) openBrowser(SITE_URL + (process.env.SHARE ? '/#/admin' : ''));
  if (process.env.SHARE) require('./src/tunnel').startTunnel(PORT, (url) => { publicUrl = url; });
});
