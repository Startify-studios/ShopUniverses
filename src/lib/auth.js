// ========================================================
// AUTH.JS — Autenticación de Administrador, Cookies y CSRF
// ========================================================
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { config } from '../config.js';
import { getDb, isFirebaseConfigured } from './firebase.js';
import { InventoryError } from './inventory.js';
import { nowIso } from './util.js';

export const COOKIE_NAME = 'su_admin';
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
export const ADMIN_ROLES = ['owner', 'seller'];
const ADMINS_COL = 'admins';
const DUMMY_HASH = bcrypt.hashSync('shopuniverses-dummy-padding-key', 10);

export function normalizeRole(raw) {
  return String(raw || '').trim().toLowerCase() === 'seller' ? 'seller' : 'owner';
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/** Valida los requisitos mínimos de seguridad de una contraseña administrativa. */
export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.trim().length < 10) {
    return 'La contraseña debe tener al menos 10 caracteres.';
  }
  if (pw.length > 200) return 'La contraseña es demasiado larga.';
  return '';
}

export function isValidAdminIdentifier(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) || /^[a-z0-9._-]{3,40}$/.test(s);
}

/** Crea o actualiza un usuario administrador o colaborador en Firestore con hash bcrypt. */
export async function createAdmin(email, password, name = 'Administración', opts = {}) {
  const normEmail = String(email || '').trim().toLowerCase();
  const cleanPw = String(password || '').trim();
  if (!isValidAdminIdentifier(normEmail)) {
    throw new InventoryError(
      'Usuario o correo inválido. Usa un correo válido o un usuario de 3 a 40 caracteres (letras, números, ".", "_" o "-").',
      400,
    );
  }
  const bad = validatePassword(cleanPw);
  if (bad) throw new InventoryError(bad, 400);

  const role = normalizeRole(opts.role);
  const active = opts.active === undefined ? true : Boolean(opts.active);
  const doc = {
    email: normEmail,
    name: String(name || 'Administración').trim(),
    role,
    active,
    passwordHash: bcrypt.hashSync(cleanPw, 12),
    updatedAt: nowIso(),
  };
  await getDb().collection(ADMINS_COL).doc(normEmail).set(doc, { merge: true });
  return { email: normEmail, name: doc.name, role, active };
}

/** Lista los usuarios administrativos sin exponer hashes de contraseña. */
export async function listAdmins() {
  if (!isFirebaseConfigured()) return [];
  const snap = await getDb().collection(ADMINS_COL).get();
  const list = [];
  snap.forEach((doc) => {
    const d = doc.data() || {};
    list.push({
      email: String(d.email || doc.id).trim().toLowerCase(),
      name: String(d.name || 'Administración').trim(),
      role: normalizeRole(d.role),
      active: d.active !== false,
      updatedAt: d.updatedAt || null,
    });
  });
  return list.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'owner' ? -1 : 1;
    return a.email.localeCompare(b.email);
  });
}

/** Activa o pausa el acceso de un colaborador en Firestore. */
export async function setAdminActive(email, active, { actorEmail = '' } = {}) {
  const normEmail = String(email || '').trim().toLowerCase();
  const normActor = String(actorEmail || '').trim().toLowerCase();
  if (!normEmail) throw new InventoryError('Usuario inválido.', 400);
  if (normEmail === normActor && !active) {
    throw new InventoryError('No puedes pausar tu propia cuenta de administrador.', 400);
  }
  const ref = getDb().collection(ADMINS_COL).doc(normEmail);
  const snap = await ref.get();
  if (!snap.exists) throw new InventoryError('Usuario no encontrado.', 404);
  await ref.set({ active: Boolean(active), updatedAt: nowIso() }, { merge: true });
  return { email: normEmail, active: Boolean(active) };
}

/** Restablece la contraseña de un usuario del equipo (uso exclusivo de owner). */
export async function resetAdminPassword(email, newPassword) {
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normEmail) throw new InventoryError('Usuario inválido.', 400);
  const cleanNext = String(newPassword || '').trim();
  const bad = validatePassword(cleanNext);
  if (bad) throw new InventoryError(bad, 400);

  const ref = getDb().collection(ADMINS_COL).doc(normEmail);
  const snap = await ref.get();
  if (!snap.exists) throw new InventoryError('Usuario no encontrado.', 404);
  await ref.set(
    { passwordHash: bcrypt.hashSync(cleanNext, 12), updatedAt: nowIso() },
    { merge: true },
  );
  return { email: normEmail };
}

/**
 * Crea automáticamente el primer administrador en Firestore usando ADMIN_EMAIL y ADMIN_PASSWORD
 * si la colección `admins` está vacía (modelo Kobra).
 */
export async function ensureAdminFromEnv() {
  if (!isFirebaseConfigured() || !config.adminEmail || !config.adminPassword) return false;
  try {
    const existing = await getDb().collection(ADMINS_COL).limit(1).get();
    if (existing.size > 0) return false;

    const bad = validatePassword(config.adminPassword);
    if (bad) {
      console.warn(`[admin] ADMIN_PASSWORD no se usó: ${bad}`);
      return false;
    }

    await createAdmin(config.adminEmail, config.adminPassword, 'Administración');
    console.log(`[admin] Usuario administrador creado en Firestore: ${config.adminEmail}`);
    return true;
  } catch (err) {
    console.warn('[admin] No se pudo verificar/crear admin en Firestore:', err.message);
    return false;
  }
}

/** Parsea las cookies de la cabecera HTTP Cookie. */
export function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

/** Verifica credenciales contra Firestore (`admins/{email}`) o `.env` como respaldo inicial. */
export async function verifyAdminCredentials(email, password) {
  const normEmail = String(email || '').trim().toLowerCase();
  const pw = String(password || '').trim();
  if (!normEmail || !pw) return null;

  if (isFirebaseConfigured()) {
    try {
      const snap = await getDb().collection(ADMINS_COL).doc(normEmail).get();
      if (snap.exists && snap.data()?.passwordHash) {
        const data = snap.data();
        if (data.active === false) {
          if (!process.env.NODE_TEST_CONTEXT) {
            console.warn(`[auth] Acceso pausado para usuario: ${normEmail}`);
          }
          return null;
        }
        const ok = bcrypt.compareSync(pw, String(data.passwordHash));
        if (!ok && !process.env.NODE_TEST_CONTEXT) {
          console.warn(`[auth] Contraseña incorrecta para administrador registrado: ${normEmail}`);
        }
        return ok
          ? {
              email: normEmail,
              name: String(data.name || 'Administración').trim(),
              role: normalizeRole(data.role),
            }
          : null;
      }
    } catch (err) {
      console.warn('[auth] No se pudo consultar admins en Firestore:', err.message);
    }
  }

  // Respaldo contra variables de entorno si aún no existe registro en Firestore
  bcrypt.compareSync(pw, DUMMY_HASH);
  const envEmail = String(config.adminEmail || '').trim().toLowerCase();
  const envPass = String(config.adminPassword || '').trim();
  if (!envPass) return null;

  const validEmails = new Set([envEmail, 'admin@shopuniverses.com'].filter(Boolean));
  const emailMatch = [...validEmails].some((allowed) => safeEqualStr(normEmail, allowed));
  const passMatch = crypto.timingSafeEqual(sha256(pw), sha256(envPass));

  if ((!emailMatch || !passMatch) && !process.env.NODE_TEST_CONTEXT) {
    console.warn(
      `[auth] Login rechazado para "${normEmail}" (emailMatch=${emailMatch}, passMatch=${passMatch})`,
    );
  }

  return emailMatch && passMatch
    ? { email: normEmail, name: 'Administración', role: 'owner' }
    : null;
}

/** Cambia la contraseña del administrador guardando el hash bcrypt en Firestore. */
export async function changeAdminPassword(email, currentPassword, newPassword) {
  const normEmail = String(email || '').trim().toLowerCase();
  const ok = await verifyAdminCredentials(normEmail, currentPassword);
  if (!ok) {
    throw new InventoryError('La contraseña actual es incorrecta.', 401);
  }
  const cleanNext = String(newPassword || '').trim();
  const bad = validatePassword(cleanNext);
  if (bad) {
    throw new InventoryError(bad, 400);
  }

  await getDb().collection(ADMINS_COL).doc(normEmail).set(
    {
      email: normEmail,
      passwordHash: bcrypt.hashSync(cleanNext, 12),
      updatedAt: nowIso(),
    },
    { merge: true },
  );
  return true;
}

/** Genera un token de sesión firmado con HMAC-SHA256. */
export function createSessionToken(emailOrUser) {
  const user =
    typeof emailOrUser === 'object' && emailOrUser !== null
      ? emailOrUser
      : { email: emailOrUser, name: 'Administración', role: 'owner' };
  const email = String(user.email || '').trim().toLowerCase();
  const payload = {
    email,
    name: String(user.name || email).trim(),
    role: normalizeRole(user.role),
    csrf: crypto.randomBytes(16).toString('base64url'),
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

/** Valida un token de sesión y devuelve su payload o null. */
export function verifySessionToken(token) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  const [payloadB64, sig] = parts;
  const expected = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
  if (!safeEqualStr(sig, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (
      !payload ||
      typeof payload.email !== 'string' ||
      !payload.email ||
      typeof payload.csrf !== 'string' ||
      !payload.csrf ||
      typeof payload.exp !== 'number' ||
      Date.now() > payload.exp
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function cookieAttrs(maxAgeSec) {
  const maxAgePart = typeof maxAgeSec === 'number' ? `; Max-Age=${maxAgeSec}` : '';
  return `Path=/${maxAgePart}; HttpOnly; SameSite=Lax${config.isProd ? '; Secure' : ''}`;
}

/** Inicia la sesión administrativa escribiendo la cookie firmada HttpOnly (sesión de navegador). */
export function startAdminSession(res, emailOrUser) {
  const token = createSessionToken(emailOrUser);
  res.append('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieAttrs(null)}`);
  return token;
}

/** Cierra la sesión administrativa limpiando la cookie. */
export function clearAdminSession(res) {
  res.append('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttrs(0)}`);
}

/** Carga req.admin, req.csrf y res.locals si existe una sesión válida. */
export function loadAdmin(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const session = verifySessionToken(cookies[COOKIE_NAME]);
  if (session) {
    const role = normalizeRole(session.role);
    req.admin = {
      email: session.email,
      name: String(session.name || session.email).trim(),
      role,
      isOwner: role === 'owner',
    };
    req.csrf = session.csrf;
    res.locals.admin = req.admin;
    res.locals.csrf = session.csrf;
    res.set('Cache-Control', 'no-store');
  } else {
    req.admin = null;
    req.csrf = '';
    res.locals.admin = null;
    res.locals.csrf = '';
  }
  next();
}

/** Exige sesión administrativa activa; si no la hay, redirige a /admin/login. */
export function requireAdmin(req, res, next) {
  if (req.admin) return next();
  res.redirect('/admin/login');
}

/** Exige rol de administrador principal (owner). */
export function requireOwner(req, res, next) {
  if (req.admin?.isOwner) return next();
  res
    .status(403)
    .type('text/plain')
    .send('Acceso restringido: esta acción es exclusiva del administrador principal.');
}

/** Valida el token CSRF en formularios POST administrativos. */
export function checkCsrf(req, res, next) {
  const sent = String(req.body?._csrf || '');
  if (sent.length > 0 && req.csrf && safeEqualStr(sent, req.csrf)) {
    return next();
  }
  res.status(403).type('text/plain').send('Sesión vencida o formulario inválido. Recarga la página e inténtalo de nuevo.');
}
