const express = require('express'), cors = require('cors'), multer = require('multer'), bcrypt = require('bcryptjs'),
  jwt = require('jsonwebtoken'), XLSX = require('xlsx'), PDFDocument = require('pdfkit'), fs = require('fs'),
  path = require('path'), crypto = require('crypto');
const L = require('./lib'), { leerFlota, probar } = require('./geotab');

const PORT = process.env.PORT || 3000;
const APP_NAME = process.env.APP_NAME || 'Órdenes de Servicio';
const EMPRESA = process.env.EMPRESA || APP_NAME;
const BRAND = /^#[0-9a-fA-F]{6}$/.test(process.env.BRAND_COLOR || '') ? process.env.BRAND_COLOR : '#0f766e';
const TAGLINE = process.env.APP_TAGLINE || 'Órdenes de servicio y seguimiento de instalaciones';
const NOTA_PDF = process.env.PDF_NOTE || '';
const USE_ELEC = process.env.ELEC_TABLE !== '0';
const ARNESES = ['Sin arnés (conexión directa al OBD)', 'Arnés en Y para OBD', 'Arnés de alimentación directa a batería', 'Arnés para cámara / periféricos', 'Arnés especial por tipo de unidad', 'Otro'];
const DIR = process.env.DATA_DIR || __dirname;
const ODS = path.join(DIR, 'ods'), FILE = path.join(DIR, 'db.json');
const LOGO = path.join(__dirname, 'public', 'logo.png');
const P = (process.env.DB_PREFIX || 'adf_').toLowerCase().replace(/[^a-z0-9_]/g, '');
fs.mkdirSync(ODS, { recursive: true });

// ---------- Almacenamiento: base de datos externa (DATABASE_URL) o archivo local ----------
const USE_PG = !!process.env.DATABASE_URL;
let pool = null;
if (USE_PG) {
  const u = new URL(process.env.DATABASE_URL.trim().replace(/^["']|["']$/g, ''));
  ['sslmode', 'channel_binding'].forEach(k => u.searchParams.delete(k));
  pool = new (require('pg').Pool)({ connectionString: u.toString(), ssl: { rejectUnauthorized: false }, max: 4 });
}
let db = { usuarios: [], servicios: [], validaciones: [], material: [], salidas: [], traslados: [], inventario: [], comisiones: {}, rma: [], turnoExc: [], geotabBases: [], config: {} }, pend = false, guardando = false;
async function volcar() {
  guardando = true;
  while (pend) {
    pend = false;
    try { await pool.query(`INSERT INTO ${P}estado (id, datos) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET datos = EXCLUDED.datos`, [JSON.stringify(db)]); }
    catch (e) { console.error('No se pudo guardar en la base de datos:', e.message); }
  }
  guardando = false;
}
const save = () => { if (!USE_PG) return fs.writeFileSync(FILE, JSON.stringify(db)); pend = true; if (!guardando) volcar(); };
async function cargar() {
  if (!USE_PG) { try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) {} return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS ${P}estado (id INT PRIMARY KEY, datos JSONB NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS ${P}pdfs (nombre TEXT PRIMARY KEY, datos BYTEA NOT NULL, creado TIMESTAMPTZ DEFAULT now())`);
  const r = await pool.query(`SELECT datos FROM ${P}estado WHERE id = 1`);
  if (r.rows[0]) db = r.rows[0].datos;
}
// Archivos (PDF, fotos pendientes de firma, firma del técnico, logo): en la base de datos o en la carpeta local
async function blobPut(n, buf) {
  if (USE_PG) await pool.query(`INSERT INTO ${P}pdfs (nombre, datos) VALUES ($1, $2) ON CONFLICT (nombre) DO UPDATE SET datos = EXCLUDED.datos`, [n, buf]);
  else fs.writeFileSync(path.join(ODS, n), buf);
}
async function blobGet(n) {
  if (USE_PG) { const r = await pool.query(`SELECT datos FROM ${P}pdfs WHERE nombre = $1`, [n]); return r.rows[0] ? r.rows[0].datos : null; }
  const f = path.join(ODS, n); return fs.existsSync(f) ? fs.readFileSync(f) : null;
}
async function blobDel(n) {
  if (!n) return;
  try { if (USE_PG) await pool.query(`DELETE FROM ${P}pdfs WHERE nombre = $1`, [n]); else fs.unlink(path.join(ODS, n), () => {}); } catch (e) {}
}
const t = v => String(v ?? '').trim(), nm = v => t(v).toUpperCase();
const limpia = v => t(v).replace(/^["']|["']$/g, '');

// ---------- Configuración (variables de Render + cambios hechos desde el panel) ----------
function conf() {
  const c = db.config || {};
  return {
    nombre: t(c.nombre) || APP_NAME, empresa: t(c.empresa) || EMPRESA,
    color: /^#[0-9a-fA-F]{6}$/.test(c.color || '') ? c.color : BRAND, lema: c.lema !== undefined ? t(c.lema) : TAGLINE,
    nota: c.nota !== undefined ? t(c.nota) : NOTA_PDF, arneses: Array.isArray(c.arneses) ? c.arneses : ARNESES,
    formatos: L.normFormatos(c.formatos, { campos: c.campos, elec: c.elec !== undefined ? !!c.elec : USE_ELEC }), logo: !!c.logo, checklist: L.checkValid(c.checklist) };
}

// ---------- Cuenta inicial del coordinador ----------
const ADMIN_USER = limpia(process.env.ADMIN_USER || 'cesar.admin').toLowerCase(), ENV_PASS = limpia(process.env.ADMIN_PASS);
let SECRET = process.env.JWT_SECRET || '';
function sembrar() {
  db.usuarios = db.usuarios || []; db.servicios = db.servicios || []; db.validaciones = db.validaciones || []; db.material = db.material || []; db.salidas = db.salidas || []; db.traslados = db.traslados || []; db.inventario = db.inventario || []; db.comisiones = db.comisiones || {}; db.rma = db.rma || []; db.turnoExc = db.turnoExc || []; db.geotabBases = db.geotabBases || []; db.config = db.config || {};
  if (!SECRET) { db.secret = db.secret || crypto.randomBytes(32).toString('hex'); SECRET = db.secret; }
  if (ENV_PASS) {
    const hash = bcrypt.hashSync(ENV_PASS, 10), c = db.usuarios.find(u => u.usuario === ADMIN_USER);
    if (c) { c.hash = hash; c.rol = 'coord'; c.activo = true; delete c.debeCambiar; }
    else db.usuarios.push({ usuario: ADMIN_USER, nombre: process.env.ADMIN_NAME || 'Coordinador', rol: 'coord', activo: true, hash });
  } else {
    if (!db.usuarios.some(u => u.rol === 'coord')) db.usuarios.push({ usuario: ADMIN_USER, nombre: process.env.ADMIN_NAME || 'Coordinador', rol: 'coord', activo: true, hash: bcrypt.hashSync('admin123', 10) });
    db.usuarios.forEach(u => { if (u.rol === 'coord' && bcrypt.compareSync('admin123', u.hash)) u.debeCambiar = true; });
  }
  save();
}

// ---------- Utilidades de API ----------
const ok = (res, x = {}) => res.json({ exito: true, success: true, ...x });
const bad = (res, c, e) => res.status(c).json({ exito: false, success: false, error: e });
const auth = (req, res, next) => {
  try {
    const p = jwt.verify((req.headers.authorization || '').slice(7), SECRET), u = db.usuarios.find(x => x.usuario === p.usuario);
    if (!u || u.activo === false) return bad(res, 401, 'Sesión no válida');
    req.u = { usuario: u.usuario, nombre: u.nombre, rol: u.rol, cliente: u.cliente || '', telefono: u.telefono || '' }; next();
  } catch (e) { bad(res, 401, 'Sesión no válida'); }
};
const rol = (...r) => (req, res, next) => r.includes(req.u.rol) ? next() : bad(res, 403, 'No tienes permiso para hacer esto');
const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024 } });
const ROLES = ['coord', 'tec', 'soporte', 'cliente'];
const publico = ({ hash, ...u }) => u;
const hhmm = v => /^\d{1,2}:\d{2}$/.test(t(v)) ? t(v) : '';
// Servicios que puede ver cada usuario; y versión sin datos internos (tokens, archivos)
const visibles = u => u.rol === 'tec' ? db.servicios.filter(s => nm(s.tecnico) === nm(u.nombre))
  : u.rol === 'cliente' ? db.servicios.filter(s => u.cliente && nm(s.cliente) === nm(u.cliente)) : db.servicios;
const pub = ({ firmaToken, firmaExp, fotosMeta, firmaTecBlob, firmando, uid, firmaInfo, ...r }) => ({ ...r, firmadoRemoto: !!firmaInfo });
const dataImg = u => u && String(u).startsWith('data:image') ? Buffer.from(String(u).split(',')[1], 'base64') : null;

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer' }); next(); });
app.use(cors()); app.use(express.json({ limit: '2mb' }));

app.get('/ods/:nombre', async (req, res) => {
  const n = req.params.nombre;
  if (!/^[\w.-]+\.pdf$/.test(n)) return res.status(404).end();
  try { const b = await blobGet(n); if (b) return res.set('Content-Disposition', (req.query.dl === '1' ? 'attachment' : 'inline') + '; filename="' + n + '"').type('application/pdf').send(b); } catch (e) {}
  res.status(404).type('text').send('Documento no encontrado');
});
// Logo: el que sube el coordinador desde el panel, o public/logo.png
app.get('/logo', async (req, res) => {
  let b = null; try { b = await blobGet('logo_marca'); } catch (e) {}
  if (!b && fs.existsSync(LOGO)) b = fs.readFileSync(LOGO);
  if (!b) return res.status(404).end();
  res.set('Cache-Control', 'no-cache').type(b[0] === 0xFF ? 'image/jpeg' : 'image/png').send(b);
});
app.get('/firmar/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'firmar.html')));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/version', (req, res) => res.json({ version: '5.4', app: conf().nombre }));
const geotabCfg = () => process.env.GEOTAB_DATABASE && process.env.GEOTAB_USER && process.env.GEOTAB_PASSWORD
  ? { server: process.env.GEOTAB_SERVER, database: limpia(process.env.GEOTAB_DATABASE), user: limpia(process.env.GEOTAB_USER), password: limpia(process.env.GEOTAB_PASSWORD) } : null;
app.get('/api/config', (req, res) => { const c = conf(); ok(res, { ...c, estadosCheck: L.ESTADOS_CHECK, combustible: L.COMBUSTIBLE, motivos: L.MOTIVOS, elecItems: L.ELEC, categorias: L.CATEGORIAS, geotab: !!geotabCfg() || (db.geotabBases || []).some(b => b.activo !== false) }); });
app.put('/api/config', auth, rol('coord'), (req, res) => {
  const b = req.body, c = db.config = db.config || {};
  if (b.nombre !== undefined) c.nombre = t(b.nombre).slice(0, 60);
  if (b.empresa !== undefined) c.empresa = t(b.empresa).slice(0, 80);
  if (b.lema !== undefined) c.lema = t(b.lema).slice(0, 120);
  if (b.nota !== undefined) c.nota = t(b.nota).slice(0, 600);
  if (b.color !== undefined) { if (!/^#[0-9a-fA-F]{6}$/.test(t(b.color))) return bad(res, 400, 'Color no válido'); c.color = t(b.color); }
  if (b.arneses !== undefined) c.arneses = (Array.isArray(b.arneses) ? b.arneses : String(b.arneses).split('\n')).map(x => t(x).slice(0, 80)).filter(Boolean).slice(0, 40);
  if (b.formatos !== undefined) c.formatos = L.normFormatos(b.formatos, {});
  if (b.checklist !== undefined) c.checklist = L.checkValid(b.checklist);
  save(); ok(res, { config: conf() });
});
app.post('/api/config/logo', auth, rol('coord'), up.single('logo'), async (req, res) => {
  const f = req.file;
  if (!f) return bad(res, 400, 'Elige una imagen');
  if (f.size > 1024 * 1024) return bad(res, 400, 'El logo debe pesar menos de 1 MB');
  const png = f.buffer[0] === 0x89 && f.buffer[1] === 0x50, jpg = f.buffer[0] === 0xFF && f.buffer[1] === 0xD8;
  if (!png && !jpg) return bad(res, 400, 'Usa una imagen PNG o JPG');
  try { await blobPut('logo_marca', f.buffer); db.config = db.config || {}; db.config.logo = true; save(); ok(res); }
  catch (e) { bad(res, 500, 'No se pudo guardar el logo'); }
});
app.delete('/api/config/logo', auth, rol('coord'), async (req, res) => { await blobDel('logo_marca'); db.config = db.config || {}; db.config.logo = false; save(); ok(res); });

// ---------- Sesión ----------
const fallos = {};   // 8 fallos por IP cada 15 minutos
app.post('/api/login', (req, res) => {
  const ip = req.ip, f = fallos[ip], vigente = f && Date.now() - f.t < 15 * 60e3;
  if (vigente && f.n >= 8) return bad(res, 429, 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.');
  const u = db.usuarios.find(x => x.usuario === t(req.body.usuario).toLowerCase());
  if (!u || u.activo === false || !bcrypt.compareSync(String(req.body.password || ''), u.hash)) {
    fallos[ip] = { n: vigente ? f.n + 1 : 1, t: Date.now() };
    console.log('Login fallido para "' + t(req.body.usuario) + '".');
    return bad(res, 401, 'Usuario o contraseña incorrectos');
  }
  delete fallos[ip];
  const usuario = { usuario: u.usuario, nombre: u.nombre, rol: u.rol };
  ok(res, { token: jwt.sign(usuario, SECRET, { expiresIn: '12h' }), usuario: { ...usuario, debeCambiar: !!u.debeCambiar } });
});
app.get('/api/yo', auth, (req, res) => { const u = db.usuarios.find(x => x.usuario === req.u.usuario); ok(res, { usuario: { ...req.u, debeCambiar: !!u.debeCambiar } }); });
app.put('/api/yo/password', auth, (req, res) => {
  const u = db.usuarios.find(x => x.usuario === req.u.usuario), nueva = String(req.body.nueva || '');
  if (!bcrypt.compareSync(String(req.body.actual || ''), u.hash)) return bad(res, 400, 'La contraseña actual no es correcta');
  if (nueva.length < 8 || nueva === 'admin123') return bad(res, 400, 'La nueva contraseña debe tener al menos 8 caracteres y no ser la inicial');
  u.hash = bcrypt.hashSync(nueva, 10); delete u.debeCambiar; save(); ok(res);
});

// ---------- Usuarios (coordinadores, técnicos, soporte y clientes) ----------
app.get('/api/usuarios', auth, rol('coord'), (req, res) => ok(res, { usuarios: db.usuarios.map(publico) }));
app.post('/api/usuarios', auth, rol('coord'), (req, res) => {
  const usuario = t(req.body.usuario).toLowerCase().replace(/[^a-z0-9._-]/g, ''), nombre = t(req.body.nombre), pass = String(req.body.password || ''), r = t(req.body.rol);
  if (!usuario || !nombre || pass.length < 6 || !ROLES.includes(r)) return bad(res, 400, 'Falta usuario, nombre, rol o contraseña (mínimo 6 caracteres)');
  if (db.usuarios.some(u => u.usuario === usuario)) return bad(res, 409, 'Ese usuario ya existe');
  const n = { usuario, nombre, rol: r, activo: true, hash: bcrypt.hashSync(pass, 10) };
  if (t(req.body.telefono)) n.telefono = t(req.body.telefono).slice(0, 30);
  if (r === 'soporte') { const i = hhmm(req.body.turnoInicio), f = hhmm(req.body.turnoFin); if (!i || !f) return bad(res, 400, 'Indica el horario de turno del soporte (inicio y fin)'); n.turno = { inicio: i, fin: f }; }
  if (r === 'cliente') { if (!t(req.body.cliente)) return bad(res, 400, 'Escribe el nombre del cliente tal como aparece en sus órdenes'); n.cliente = t(req.body.cliente); }
  db.usuarios.push(n); save(); ok(res);
});
app.put('/api/usuarios/:usuario', auth, rol('coord'), (req, res) => {
  const u = db.usuarios.find(x => x.usuario === req.params.usuario), b = req.body;
  if (!u) return bad(res, 404, 'Usuario no encontrado');
  const propio = u.usuario === req.u.usuario, coordsActivos = db.usuarios.filter(x => x.rol === 'coord' && x.activo !== false).length;
  if (b.password !== undefined) { if (String(b.password).length < 6) return bad(res, 400, 'La contraseña debe tener al menos 6 caracteres'); u.hash = bcrypt.hashSync(String(b.password), 10); delete u.debeCambiar; }
  if (b.activo !== undefined) {
    if (propio && !b.activo) return bad(res, 400, 'No puedes desactivar tu propia cuenta');
    if (!b.activo && u.rol === 'coord' && coordsActivos < 2) return bad(res, 400, 'Debe quedar al menos un coordinador activo');
    u.activo = !!b.activo;
  }
  if (b.rol !== undefined) {
    if (!ROLES.includes(b.rol)) return bad(res, 400, 'Rol no válido');
    if (propio && b.rol !== 'coord') return bad(res, 400, 'No puedes quitarte el rol de coordinador');
    if (u.rol === 'coord' && b.rol !== 'coord' && coordsActivos < 2) return bad(res, 400, 'Debe quedar al menos un coordinador activo');
    u.rol = b.rol;
  }
  if (b.nombre !== undefined && t(b.nombre)) u.nombre = t(b.nombre);
  if (b.telefono !== undefined) { if (t(b.telefono)) u.telefono = t(b.telefono).slice(0, 30); else delete u.telefono; }
  if (b.cliente !== undefined && t(b.cliente)) u.cliente = t(b.cliente);
  if (b.turnoInicio !== undefined || b.turnoFin !== undefined) { const i = hhmm(b.turnoInicio), f = hhmm(b.turnoFin); if (i && f) u.turno = { inicio: i, fin: f }; }
  if (u.rol === 'soporte' && !u.turno) u.turno = { inicio: '07:00', fin: '15:00' };
  if (u.rol === 'cliente' && !u.cliente) return bad(res, 400, 'Escribe el nombre del cliente');
  save(); ok(res);
});
app.delete('/api/usuarios/:usuario', auth, rol('coord'), (req, res) => {
  const u = db.usuarios.find(x => x.usuario === req.params.usuario);
  if (!u) return bad(res, 404, 'Usuario no encontrado');
  if (u.usuario === req.u.usuario) return bad(res, 400, 'No puedes eliminar tu propia cuenta');
  if (u.rol === 'coord' && db.usuarios.filter(x => x.rol === 'coord' && x.activo !== false).length < 2) return bad(res, 400, 'Debe quedar al menos un coordinador activo');
  db.usuarios = db.usuarios.filter(x => x !== u); save(); ok(res);
});

// ---------- Servicios ----------
app.get('/api/servicios', auth, (req, res) => ok(res, { servicios: visibles(req.u).slice().reverse().map(s => ({ ...pub(s), duracion: L.minutos(s) })) }));
const fmtDe = s => { const f = conf().formatos; return f.find(x => x.id === s.formato) || f[0]; };
const nuevoServicio = o => ({ formato: conf().formatos[0].id, proveedor: conf().empresa, instalador: '', camara: 'No', accesorios: '', estatus: 'Enviado', urlDoc: '', creadoEn: Date.now(), ...o });
app.post('/api/servicios', auth, rol('coord'), (req, res) => {
  const b = req.body, folio = t(b.folioAcuerdo);
  if (!folio || !t(b.tecnicoAsignado)) return bad(res, 400, 'Falta el folio o el técnico');
  if (db.servicios.some(s => nm(s.folio) === nm(folio))) return bad(res, 409, 'Ya existe ese folio');
  db.servicios.push(nuevoServicio({ folio, tecnico: t(b.tecnicoAsignado), cliente: t(b.cliente), razon: t(b.razonSocial), lugar: t(b.lugarAtencion),
    recibe: t(b.recibe), contacto: t(b.contacto), ciudad: t(b.ciudad), edo: t(b.estado), motivo: t(b.motivo) || 'Instalación',
    fecha: t(b.fecha) || new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10).split('-').reverse().join('/'), hora: t(b.hora),
    camara: t(b.camara) || 'No', accesorios: t(b.accesorios), ...(conf().formatos.some(f => f.id === b.formato) ? { formato: b.formato } : {}) }));
  save(); ok(res);
});
async function borraArchivos(s) {
  await blobDel(s.urlDoc ? s.urlDoc.replace('/ods/', '') : ''); await blobDel(s.urlChk ? s.urlChk.replace('/ods/', '') : ''); await blobDel(s.firmaTecBlob);
  for (const m of (s.fotosMeta || [])) await blobDel(m.nombre);
}
app.delete('/api/servicios/:folio', auth, rol('coord'), async (req, res) => {
  const sv = db.servicios.find(s => nm(s.folio) === nm(req.params.folio));
  if (sv) await borraArchivos(sv);
  db.servicios = db.servicios.filter(s => nm(s.folio) !== nm(req.params.folio));
  db.validaciones = db.validaciones.filter(v => nm(v.folio) !== nm(req.params.folio)); save(); ok(res);
});
// El técnico abre el servicio: de aquí se mide el tiempo de servicio
app.post('/api/servicios/:folio/abrir', auth, rol('tec'), (req, res) => {
  const s = db.servicios.find(x => nm(x.folio) === nm(req.params.folio));
  if (!s || nm(s.tecnico) !== nm(req.u.nombre)) return bad(res, 404, 'Servicio no encontrado');
  if (s.estatus === 'Enviado') { s.estatus = 'En curso'; s.abiertoEn = Date.now(); save(); }
  ok(res);
});
// Carga masiva con la plantilla de Excel (hoja "Servicios", 16 columnas). Revisa cada fila y dice qué le falta.
const sinAc2 = v => L.sinAc(t(v)).toLowerCase();
function fechaXls(v) {
  const x = t(v); let m;
  if (/^\d{5}(\.\d+)?$/.test(x)) { const d = new Date(Math.round((parseFloat(x) - 25569) * 864e5)); return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`; }
  if ((m = x.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return `${m[3].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[1]}`;
  if ((m = x.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/))) return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3].length === 2 ? '20' + m[3] : m[3]}`;
  return '';
}
function horaXls(v) {
  const x = t(v).toLowerCase(); let m;
  if (/^0?\.\d+$/.test(x)) { const min = Math.round(parseFloat(x) * 1440); return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
  if ((m = x.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(a\.?\s*m\.?|p\.?\s*m\.?)?$/))) { let h = +m[1]; if (m[3] && m[3][0] === 'p' && h < 12) h += 12; if (m[3] && m[3][0] === 'a' && h === 12) h = 0; return h < 24 && +m[2] < 60 ? `${String(h).padStart(2, '0')}:${m[2]}` : ''; }
  return '';
}
app.post('/api/servicios/importar', auth, rol('coord'), up.single('archivo'), (req, res) => {
  try {
    if (!req.file) return bad(res, 400, 'Elige el archivo de Excel');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets['Servicios'] || wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: '' }).slice(1);
    const tecs = db.usuarios.filter(u => u.rol === 'tec' && u.activo !== false);
    let n = 0, dup = 0; const errores = [];
    rows.forEach((r, i) => {
      const fila = i + 2, [folio, tecnico0, fecha0, hora0, motivo0, camara, accesorios, cliente, razon, lugar, recibe, contacto, ciudad, edo, proveedor, instalador] = r.map(t);
      if (!r.some(x => t(x))) return;
      if (!folio || nm(folio) === 'EJEMPLO') return;
      const falta = [['Técnico', tecnico0], ['Fecha', fecha0], ['Hora', hora0], ['Motivo', motivo0], ['Nombre del cliente', cliente], ['Razón social', razon], ['Lugar de atención', lugar], ['Quien recibe', recibe], ['Contacto', contacto], ['Ciudad', ciudad], ['Estado', edo]].filter(x => !x[1]).map(x => x[0]);
      if (falta.length) return errores.push({ fila, folio, motivo: 'Falta: ' + falta.join(', ') });
      const tec = tecs.find(u => sinAc2(u.nombre) === sinAc2(tecnico0));
      if (!tec) return errores.push({ fila, folio, motivo: `El técnico "${tecnico0}" no existe o está inactivo (debe escribirse igual que en Usuarios)` });
      const motivo = L.MOTIVOS.find(m => sinAc2(m) === sinAc2(motivo0));
      if (!motivo) return errores.push({ fila, folio, motivo: `Motivo "${motivo0}" no válido (usa: ${L.MOTIVOS.join(', ')})` });
      const fecha = fechaXls(fecha0), hora = horaXls(hora0);
      if (!fecha) return errores.push({ fila, folio, motivo: `Fecha "${fecha0}" no válida (usa dd/mm/aaaa)` });
      if (!hora) return errores.push({ fila, folio, motivo: `Hora "${hora0}" no válida (usa HH:MM)` });
      if (db.servicios.some(s => nm(s.folio) === nm(folio))) { dup++; return errores.push({ fila, folio, motivo: 'Ese folio ya existe (no se volvió a cargar)' }); }
      db.servicios.push(nuevoServicio({ folio, tecnico: tec.nombre, fecha, hora, motivo, camara: /^s/i.test(camara) ? 'Sí' : 'No', accesorios, cliente, razon, lugar, recibe, contacto, ciudad, edo,
        ...(proveedor ? { proveedor } : {}), ...(instalador ? { instalador } : {}) }));
      n++;
    });
    save(); ok(res, { cargados: n, repetidos: dup, errores, filasIncompletas: errores.map(e => e.fila) });
  } catch (e) { bad(res, 400, 'No se pudo leer el Excel: ' + e.message); }
});

// ---------- Agenda e historial por unidad ----------
app.get('/api/agenda', auth, (req, res) => {
  const q = req.query, l = L.agenda(visibles(req.u), t(q.periodo) || '7dias', t(q.desde), t(q.hasta), Date.now(), q.todos === '1');
  ok(res, { agenda: l.map(pub) });
});
app.get('/api/unidades', auth, (req, res) => ok(res, { unidades: L.unidades(visibles(req.u), t(req.query.q)).slice(0, 60) }));


// ---------- Decodificador de VIN y sugerencia de arnés ----------
// Fuente: base pública de NHTSA (vPIC). Cubre muy bien los vehículos de mercado norteamericano; algunos modelos solo vendidos en México pueden salir incompletos.
const vinCache = new Map();
async function decodificaVin(vin) {
  const c = vinCache.get(vin); if (c && Date.now() - c.t < 30 * 864e5) return c.veh;
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch('https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/' + encodeURIComponent(vin) + '?format=json', { signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const veh = L.parseVpic(await r.json()); if (veh.marca) { if (vinCache.size > 2000) vinCache.clear(); vinCache.set(vin, { t: Date.now(), veh }); } return veh;
  } finally { clearTimeout(tm); }
}
const reglasArnes = () => L.reglasValidas((db.config || {}).reglasArnes);
const sugerenciasPara = v => [...L.sugiereArnes(v, reglasArnes(), db.servicios), ...L.guiaGeotab(v)];
app.get('/api/vin/:vin', auth, rol('coord', 'tec', 'soporte'), async (req, res) => {
  const vin = L.vinNormal(req.params.vin);
  if (!L.vinFormato(vin)) return bad(res, 400, 'El VIN debe tener 17 caracteres (letras y números; no lleva I, O ni Q)');
  let veh = null, aviso = '';
  try { veh = await decodificaVin(vin); } catch (e) { aviso = 'No se pudo consultar la base de VIN en este momento. Captura la marca y el modelo a mano.'; }
  const ok2 = !!(veh && veh.marca);
  if (veh && !ok2) aviso = 'Este VIN no aparece en la base pública (pasa en vehículos vendidos solo en México). Captura la marca y el modelo a mano para obtener la sugerencia.';
  const v = ok2 ? veh : { marca: '', modelo: '', anio: L.vinAnio(vin), cat: 'ligero' };
  ok(res, { vin, veh: v, decodificado: ok2, dvOk: L.vinCheck(vin), paisVin: L.vinPais(vin), aviso, sugerencias: ok2 ? sugerenciasPara(v) : [], avisosGeotab: ok2 ? L.avisosGeotab(v) : [] });
});
app.post('/api/arnes/sugerir', auth, rol('coord', 'tec', 'soporte'), (req, res) => {
  const b = req.body || {}, v = { marca: t(b.marca).slice(0, 40), modelo: t(b.modelo).slice(0, 40), anio: parseInt(b.anio, 10) || null, cat: L.CAT_VEH[b.cat] ? b.cat : 'ligero' };
  if (!v.marca && !v.modelo && !b.cat) return bad(res, 400, 'Escribe al menos la marca o el modelo');
  ok(res, { veh: v, sugerencias: sugerenciasPara(v), avisosGeotab: L.avisosGeotab(v) });
});
app.get('/api/reglas-arnes', auth, rol('coord'), (req, res) => ok(res, { reglas: reglasArnes(), categorias: L.CAT_VEH, geotab: Object.values(L.ARNESES_GEOTAB) }));
app.put('/api/reglas-arnes', auth, rol('coord'), (req, res) => {
  db.config = db.config || {}; db.config.reglasArnes = L.reglasValidas(req.body.reglas); save(); ok(res, { reglas: db.config.reglasArnes });
});

// ---------- Material por regresar (lo que el técnico trae de vuelta a almacén) ----------
const CONDICION = ['Sin usar', 'Usado', 'Dañado'];
app.get('/api/material', auth, rol('coord', 'tec', 'soporte'), (req, res) => {
  const l = req.u.rol === 'tec' ? db.material.filter(m => nm(m.tecnico) === nm(req.u.nombre)) : db.material;
  ok(res, { material: l.slice().reverse() });
});
app.post('/api/material', auth, rol('tec', 'coord'), (req, res) => {
  const b = req.body || {}, folio = t(b.folio), s = folio ? db.servicios.find(x => nm(x.folio) === nm(folio)) : null;
  if (folio && !s) return bad(res, 404, 'Servicio no encontrado');
  if (s && req.u.rol === 'tec' && nm(s.tecnico) !== nm(req.u.nombre)) return bad(res, 403, 'Ese servicio no está asignado a ti');
  const items = (Array.isArray(b.items) ? b.items : []).map(i => ({ material: t(i && i.material).slice(0, 80), cant: Math.max(1, Math.min(9999, parseInt(i && i.cant, 10) || 1)),
    condicion: CONDICION.includes(t(i && i.condicion)) ? t(i.condicion) : 'Sin usar', unidad: t(i && i.unidad).slice(0, 40) })).filter(i => i.material).slice(0, 30);
  if (!items.length) return bad(res, 400, 'Escribe al menos un material');
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(t(b.fecha)) ? t(b.fecha) : new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const tecnico = req.u.rol === 'coord' && t(b.tecnico) ? t(b.tecnico) : req.u.nombre;
  db.material.push({ id: crypto.randomBytes(5).toString('hex'), tecnico, folio: s ? s.folio : '', cliente: s ? s.cliente : '', fecha, items, notas: t(b.notas).slice(0, 500), estado: 'Por entregar', creadoEn: Date.now() });
  save(); ok(res);
});
app.put('/api/material/:id/recibir', auth, rol('coord'), (req, res) => {
  const m = db.material.find(x => x.id === req.params.id);
  if (!m) return bad(res, 404, 'Registro no encontrado');
  Object.assign(m, { estado: 'Recibido', recibidoPor: req.u.nombre, recibidoEn: Date.now() }); save(); ok(res);
});
app.delete('/api/material/:id', auth, rol('coord', 'tec'), (req, res) => {
  const m = db.material.find(x => x.id === req.params.id);
  if (!m) return bad(res, 404, 'Registro no encontrado');
  if (req.u.rol === 'tec' && (nm(m.tecnico) !== nm(req.u.nombre) || m.estado !== 'Por entregar')) return bad(res, 403, 'Solo puedes borrar tus registros que aún no se reciben');
  db.material = db.material.filter(x => x !== m); save(); ok(res);
});

// ---------- Evidencias: fotos de salidas en falso y comprobantes de traslados ----------
app.get('/ev/:nombre', async (req, res) => {
  const n = req.params.nombre; if (!/^ev_[a-f0-9]{24}\.jpg$/.test(n)) return res.status(404).end();
  let b = null; try { b = await blobGet(n); } catch (e) {}
  if (!b) return res.status(404).end();
  res.set('Cache-Control', 'private, max-age=86400').type('image/jpeg').send(b);
});
async function guardaFotos(files, max = 8) {
  const out = [];
  for (const f of (files || []).slice(0, max)) { if (!/^image\//.test(f.mimetype || '')) continue; const n = `ev_${crypto.randomBytes(12).toString('hex')}.jpg`; await blobPut(n, f.buffer); out.push('/ev/' + n); }
  return out;
}
const borraFotos = async l => { for (const u of (l || [])) await blobDel(String(u).replace('/ev/', '')); };
const fechaISO = v => /^\d{4}-\d{2}-\d{2}$/.test(t(v)) ? t(v) : new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
const deQuien = (req, b) => req.u.rol === 'coord' && t(b.tecnico) ? t(b.tecnico) : req.u.nombre;
const servDe = (req, folio) => {   // servicio opcional ligado al registro; el técnico solo puede usar los suyos
  if (!t(folio)) return { s: null };
  const s = db.servicios.find(x => nm(x.folio) === nm(folio));
  if (!s) return { err: [404, 'Servicio no encontrado'] };
  if (req.u.rol === 'tec' && nm(s.tecnico) !== nm(req.u.nombre)) return { err: [403, 'Ese servicio no está asignado a ti'] };
  return { s };
};
const mios = (req, l) => req.u.rol === 'tec' ? l.filter(x => nm(x.tecnico) === nm(req.u.nombre)) : l;

// ---------- Salidas en falso (el cliente canceló o no se pudo atender) ----------
const MOT_SF = ['El cliente canceló el servicio', 'El cliente no estaba', 'La unidad no estaba disponible', 'Otro'];
app.get('/api/salidas', auth, rol('coord', 'tec', 'soporte'), (req, res) => ok(res, { salidas: mios(req, db.salidas).slice().reverse(), motivos: MOT_SF }));
app.post('/api/salidas', auth, rol('tec', 'coord'), up.any(), async (req, res) => {
  try {
    const b = req.body || {}, r = servDe(req, b.folio); if (r.err) return bad(res, ...r.err);
    const s = r.s, motivo = MOT_SF.includes(t(b.motivo)) ? t(b.motivo) : MOT_SF[0];
    if (!s && !t(b.cliente)) return bad(res, 400, 'Elige el servicio o escribe el cliente');
    if (motivo === 'Otro' && !t(b.comentario)) return bad(res, 400, 'Explica qué pasó en el comentario');
    const fotos = await guardaFotos(req.files);
    db.salidas.push({ id: crypto.randomBytes(5).toString('hex'), tecnico: deQuien(req, b), folio: s ? s.folio : '', cliente: s ? s.cliente : t(b.cliente).slice(0, 80), lugar: s ? [s.lugar, s.ciudad].filter(Boolean).join(', ') : t(b.lugar).slice(0, 120),
      fecha: fechaISO(b.fecha), motivo, quien: t(b.quien).slice(0, 120), comentario: t(b.comentario).slice(0, 600), fotos, creadoEn: Date.now() });
    save(); ok(res);
  } catch (e) { console.error(e); bad(res, 500, 'No se pudo guardar: ' + e.message); }
});
app.delete('/api/salidas/:id', auth, rol('coord', 'tec'), async (req, res) => {
  const x = db.salidas.find(v => v.id === req.params.id); if (!x) return bad(res, 404, 'Registro no encontrado');
  const c = (db.comisiones || {})['f:' + x.id];
  if (req.u.rol === 'tec' && (nm(x.tecnico) !== nm(req.u.nombre) || (c && c.estado !== 'Por validar'))) return bad(res, 403, 'Ya no puedes borrar este registro; pídeselo a tu coordinador');
  await borraFotos(x.fotos); db.salidas = db.salidas.filter(v => v !== x); delete db.comisiones['f:' + x.id]; save(); ok(res);
});

// ---------- Traslados: vehículo, viáticos e insumos ----------
const VEHICULOS = ['Vehículo de la empresa', 'Vehículo propio', 'Autobús', 'Avión', 'Taxi / app', 'Otro'];
const CONCEPTOS = ['Gasolina', 'Casetas', 'Hospedaje', 'Alimentos', 'Insumos', 'Estacionamiento', 'Pasajes', 'Otro'];
const EST_TR = ['Por revisar', 'Aprobado', 'Rechazado'];
app.get('/api/traslados', auth, rol('coord', 'tec', 'soporte'), (req, res) => ok(res, { traslados: mios(req, db.traslados).slice().reverse(), vehiculos: VEHICULOS, conceptos: CONCEPTOS }));
app.post('/api/traslados', auth, rol('tec', 'coord'), up.any(), async (req, res) => {
  try {
    const b = req.body || {}, r = servDe(req, b.folio); if (r.err) return bad(res, ...r.err);
    let g = []; try { g = JSON.parse(b.gastos || '[]'); } catch (e) {}
    const gastos = (Array.isArray(g) ? g : []).map(x => ({ concepto: CONCEPTOS.includes(t(x && x.concepto)) ? t(x.concepto) : 'Otro', monto: Math.round(Math.max(0, parseFloat(x && x.monto) || 0) * 100) / 100, nota: t(x && x.nota).slice(0, 120) }))
      .filter(x => x.monto > 0).slice(0, 40);
    if (!t(b.destino)) return bad(res, 400, 'Escribe a dónde fue el traslado');
    const vehiculo = VEHICULOS.includes(t(b.vehiculo)) ? t(b.vehiculo) : VEHICULOS[0];
    const fotos = await guardaFotos(req.files, 12);
    db.traslados.push({ id: crypto.randomBytes(5).toString('hex'), tecnico: deQuien(req, b), fecha: fechaISO(b.fecha), vehiculo, placas: t(b.placas).toUpperCase().slice(0, 40), km: Math.max(0, parseInt(b.km, 10) || 0) || '',
      origen: t(b.origen).slice(0, 80), destino: t(b.destino).slice(0, 80), folio: r.s ? r.s.folio : '', cliente: r.s ? r.s.cliente : '',
      gastos, total: Math.round(gastos.reduce((a, x) => a + x.monto, 0) * 100) / 100, notas: t(b.notas).slice(0, 600), fotos, estado: 'Por revisar', creadoEn: Date.now() });
    save(); ok(res);
  } catch (e) { console.error(e); bad(res, 500, 'No se pudo guardar: ' + e.message); }
});
app.put('/api/traslados/:id/estado', auth, rol('coord'), (req, res) => {
  const x = db.traslados.find(v => v.id === req.params.id), e = t(req.body.estado);
  if (!x) return bad(res, 404, 'Registro no encontrado'); if (!EST_TR.includes(e)) return bad(res, 400, 'Estado no válido');
  Object.assign(x, { estado: e, comentario: t(req.body.comentario).slice(0, 300), revisadoPor: req.u.nombre, revisadoEn: Date.now() }); save(); ok(res);
});
app.delete('/api/traslados/:id', auth, rol('coord', 'tec'), async (req, res) => {
  const x = db.traslados.find(v => v.id === req.params.id); if (!x) return bad(res, 404, 'Registro no encontrado');
  if (req.u.rol === 'tec' && (nm(x.tecnico) !== nm(req.u.nombre) || x.estado !== 'Por revisar')) return bad(res, 403, 'Solo puedes borrar tus traslados que aún no se revisan');
  await borraFotos(x.fotos); db.traslados = db.traslados.filter(v => v !== x); save(); ok(res);
});

// ---------- Comisiones: cada servicio completado y cada salida en falso; el coordinador valida el monto ----------
const EST_COM = ['Por validar', 'Validada', 'Pagada'];
const dmy = iso => String(iso || '').split('-').reverse().join('/');
function comisiones(u) {
  const c = db.comisiones || {}, l = [], ve = x => u.rol !== 'tec' || nm(x.tecnico) === nm(u.nombre);
  db.servicios.filter(s => s.estatus === 'Completado' && ve(s)).forEach(s => l.push({ clave: 's:' + s.folio, tipo: 'Servicio', folio: s.folio, cliente: s.cliente, motivo: s.motivo, fecha: s.fecha, tecnico: s.tecnico, orden: s.completadoEn || 0 }));
  db.salidas.filter(ve).forEach(x => l.push({ clave: 'f:' + x.id, tipo: 'Salida en falso', folio: x.folio, cliente: x.cliente, motivo: x.motivo, fecha: dmy(x.fecha), tecnico: x.tecnico, orden: x.creadoEn || 0 }));
  return l.map(x => { const k = c[x.clave] || {}, estado = EST_COM.includes(k.estado) ? k.estado : 'Por validar', oculto = u.rol === 'tec' && estado === 'Por validar';
    return { ...x, estado, monto: oculto ? null : (k.monto ?? null), nota: oculto ? '' : (k.nota || ''), validadoPor: k.por || '', validadoEn: k.en || null }; })
    .sort((a, b) => b.orden - a.orden);
}
app.get('/api/comisiones', auth, rol('coord', 'tec'), (req, res) => ok(res, { comisiones: comisiones(req.u) }));
app.put('/api/comisiones', auth, rol('coord'), (req, res) => {
  const b = req.body || {}, clave = t(b.clave), estado = t(b.estado);
  if (!comisiones(req.u).some(x => x.clave === clave)) return bad(res, 404, 'Comisión no encontrada');
  if (!EST_COM.includes(estado)) return bad(res, 400, 'Estado no válido');
  const monto = t(b.monto) === '' ? null : Math.round(parseFloat(b.monto) * 100) / 100;
  if (monto != null && !(monto >= 0)) return bad(res, 400, 'El monto debe ser un número');
  if (estado !== 'Por validar' && monto == null) return bad(res, 400, 'Escribe el monto antes de validar');
  db.comisiones[clave] = { monto, estado, nota: t(b.nota).slice(0, 200), por: req.u.nombre, en: Date.now() }; save(); ok(res);
});

// ---------- Almacén: stock por técnico (lo da de alta el coordinador) ----------
const TIPOS_INV = ['GO9', 'SIM', 'Cámara', 'Arnés', 'IOX', 'Otro'], EST_SIM = ['Sin activar', 'En activación', 'Activa'], EST_INV = ['Disponible', 'Instalado', 'Dañado', 'Devuelto'];
app.get('/api/inventario', auth, rol('coord', 'tec', 'soporte'), (req, res) => ok(res, { inventario: mios(req, db.inventario), tipos: TIPOS_INV, estadosSim: EST_SIM, estados: EST_INV }));
app.post('/api/inventario', auth, rol('coord'), (req, res) => {
  const b = req.body || {}, tecnico = t(b.tecnico), tipo = TIPOS_INV.includes(t(b.tipo)) ? t(b.tipo) : 'Otro';
  if (!tecnico) return bad(res, 400, 'Elige el técnico');
  const base = { tecnico, tipo, descripcion: t(b.descripcion).slice(0, 80), estado: 'Disponible', ...(tipo === 'SIM' ? { estadoSim: EST_SIM.includes(t(b.estadoSim)) ? t(b.estadoSim) : 'Sin activar' } : {}), creadoEn: Date.now(), por: req.u.nombre };
  const series = [...new Set(String(b.series || '').split(/[\n,;]+/).map(x => nm(x).replace(/\s+/g, '')).filter(Boolean))].slice(0, 500);
  let n = 0; const rep = [];
  if (series.length) series.forEach(serie => {
    if (db.inventario.some(i => nm(i.serie) === serie && i.estado === 'Disponible')) return rep.push(serie);
    db.inventario.push({ id: crypto.randomBytes(5).toString('hex'), ...base, serie, cantidad: 1 }); n++;
  });
  else {
    const cantidad = Math.max(1, Math.min(99999, parseInt(b.cantidad, 10) || 1));
    if (!base.descripcion && tipo === 'Otro') return bad(res, 400, 'Escribe qué material es');
    db.inventario.push({ id: crypto.randomBytes(5).toString('hex'), ...base, serie: '', cantidad }); n = 1;
  }
  save(); ok(res, { agregados: n, repetidas: rep });
});
app.put('/api/inventario/:id', auth, rol('coord'), (req, res) => {
  const i = db.inventario.find(x => x.id === req.params.id), b = req.body || {}; if (!i) return bad(res, 404, 'Registro no encontrado');
  if (t(b.tecnico)) i.tecnico = t(b.tecnico);
  if (b.cantidad !== undefined) i.cantidad = Math.max(1, Math.min(99999, parseInt(b.cantidad, 10) || 1));
  if (b.descripcion !== undefined) i.descripcion = t(b.descripcion).slice(0, 80);
  if (EST_INV.includes(t(b.estado))) i.estado = t(b.estado);
  if (i.tipo === 'SIM' && EST_SIM.includes(t(b.estadoSim))) i.estadoSim = t(b.estadoSim);
  save(); ok(res);
});
app.delete('/api/inventario/:id', auth, rol('coord'), (req, res) => { db.inventario = db.inventario.filter(x => x.id !== req.params.id); save(); ok(res); });

// ---------- KPI ----------
app.get('/api/kpi', auth, rol('coord', 'soporte'), (req, res) => ok(res, L.kpi(db.servicios, t(req.query.periodo), t(req.query.desde), t(req.query.hasta))));

// ---------- Validaciones (solicitudes del técnico atendidas por soporte) ----------
app.get('/api/validaciones', auth, rol('coord', 'soporte', 'tec'), (req, res) => {
  const l = req.u.rol === 'tec' ? db.validaciones.filter(v => nm(v.tecnico) === nm(req.u.nombre)) : db.validaciones;
  ok(res, { validaciones: l.slice().reverse().map(v => ({ ...v, urlDoc: (db.servicios.find(s => nm(s.folio) === nm(v.folio)) || {}).urlDoc || '' })) });
});
app.post('/api/validaciones', auth, rol('tec', 'coord'), (req, res) => {
  const s = db.servicios.find(x => nm(x.folio) === nm(req.body.folio));
  if (!s) return bad(res, 404, 'Servicio no encontrado');
  if (req.u.rol === 'tec' && nm(s.tecnico) !== nm(req.u.nombre)) return bad(res, 403, 'Ese servicio no está asignado a ti');
  if (s.estatus !== 'Completado') return bad(res, 400, 'La orden debe estar firmada por el cliente para solicitar validación');
  if (db.validaciones.some(v => nm(v.folio) === nm(s.folio) && ['Pendiente', 'En atención'].includes(v.estado))) return bad(res, 409, 'Ya hay una solicitud abierta para este folio');
  db.validaciones.push({ id: crypto.randomBytes(5).toString('hex'), folio: s.folio, tecnico: s.tecnico, cliente: s.cliente, motivo: s.motivo, nota: t(req.body.nota).slice(0, 500), estado: 'Pendiente', creadoEn: Date.now() });
  save(); ok(res);
});
app.put('/api/validaciones/:id/atender', auth, rol('soporte', 'coord'), (req, res) => {
  const v = db.validaciones.find(x => x.id === req.params.id);
  if (!v) return bad(res, 404, 'Solicitud no encontrada');
  if (v.estado !== 'Pendiente') return bad(res, 409, 'Esta solicitud ya fue tomada por ' + (v.soporteNombre || 'alguien más'));
  Object.assign(v, { estado: 'En atención', soporte: req.u.usuario, soporteNombre: req.u.nombre, atendidoEn: Date.now() }); save(); ok(res);
});
app.put('/api/validaciones/:id/resolver', auth, rol('soporte', 'coord'), (req, res) => {
  const v = db.validaciones.find(x => x.id === req.params.id), r = t(req.body.resultado);
  if (!v) return bad(res, 404, 'Solicitud no encontrada');
  if (v.estado !== 'En atención') return bad(res, 409, 'La solicitud debe estar en atención para resolverla');
  if (req.u.rol === 'soporte' && v.soporte !== req.u.usuario) return bad(res, 403, 'La está atendiendo ' + v.soporteNombre);
  if (!['Validada', 'Requiere ajuste'].includes(r)) return bad(res, 400, 'Resultado no válido');
  const pend = (Array.isArray(req.body.pendientes) ? req.body.pendientes : []).map(x => t(x).slice(0, 90)).filter(Boolean).slice(0, 8), com = t(req.body.comentario).slice(0, 500);
  if (r === 'Requiere ajuste' && !pend.length && !com) return bad(res, 400, 'Indica qué hay que ajustar: marca un punto o escribe un comentario');
  Object.assign(v, { estado: r, comentario: com, pendientes: r === 'Requiere ajuste' ? pend : [], resueltoEn: Date.now() }); save(); ok(res);
});
app.delete('/api/validaciones/:id', auth, rol('coord'), (req, res) => { db.validaciones = db.validaciones.filter(v => v.id !== req.params.id); save(); ok(res); });

// ---------- Soporte en turno ----------
app.get('/api/turno', auth, (req, res) => ok(res, { turno: L.turno(db.usuarios, db.validaciones, Date.now(), db.turnoExc) }));

// ---------- Horario de soporte: horario por día de la semana y excepciones (día libre u horario especial) ----------
const DIAS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
app.get('/api/horario', auth, rol('coord', 'tec', 'soporte'), (req, res) => {
  const hoy = new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10);
  const sop = db.usuarios.filter(u => u.rol === 'soporte' && u.activo !== false).map(u => ({ usuario: u.usuario, nombre: u.nombre, telefono: u.telefono || '',
    dias: Array.from({ length: 7 }, (_, d) => u.horario && u.horario.dias ? (u.horario.dias[d] || null) : (u.turno ? { inicio: u.turno.inicio, fin: u.turno.fin } : null)) }));
  ok(res, { soportes: sop, dias: DIAS, semana: L.semanaSoporte(db.usuarios, db.turnoExc, Date.now(), 14),
    excepciones: db.turnoExc.filter(e => e.fecha >= hoy).sort((a, b) => a.fecha.localeCompare(b.fecha)).map(e => ({ ...e, nombre: (db.usuarios.find(u => u.usuario === e.usuario) || {}).nombre || e.usuario })) });
});
app.put('/api/horario/:usuario', auth, rol('coord'), (req, res) => {
  const u = db.usuarios.find(x => x.usuario === req.params.usuario && x.rol === 'soporte'); if (!u) return bad(res, 404, 'Soporte no encontrado');
  const ent = Array.isArray(req.body.dias) ? req.body.dias : [], dias = {};
  for (let d = 0; d < 7; d++) { const x = ent[d]; if (x && x.inicio && x.fin) { const i = hhmm(x.inicio), f = hhmm(x.fin); if (!i || !f) return bad(res, 400, 'Horario no válido el ' + DIAS[d]); dias[d] = { inicio: i, fin: f }; } }
  u.horario = { dias }; const primero = Object.values(dias)[0]; if (primero) u.turno = { ...primero };
  save(); ok(res);
});
app.post('/api/horario/excepciones', auth, rol('coord'), (req, res) => {
  const b = req.body || {}, u = db.usuarios.find(x => x.usuario === t(b.usuario) && x.rol === 'soporte'); if (!u) return bad(res, 400, 'Elige el soporte');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t(b.fecha))) return bad(res, 400, 'Elige la fecha');
  const libre = !!b.libre, i = hhmm(b.inicio), f = hhmm(b.fin);
  if (!libre && (!i || !f)) return bad(res, 400, 'Escribe el horario especial (inicio y fin)');
  db.turnoExc = db.turnoExc.filter(e => !(e.usuario === u.usuario && e.fecha === t(b.fecha)));
  db.turnoExc.push({ id: crypto.randomBytes(5).toString('hex'), usuario: u.usuario, fecha: t(b.fecha), libre, ...(libre ? {} : { inicio: i, fin: f }), nota: t(b.nota).slice(0, 120) });
  const viejo = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10); db.turnoExc = db.turnoExc.filter(e => e.fecha >= viejo);
  save(); ok(res);
});
app.delete('/api/horario/excepciones/:id', auth, rol('coord'), (req, res) => { db.turnoExc = db.turnoExc.filter(e => e.id !== req.params.id); save(); ok(res); });

// ---------- RMA: equipo con falla → ticket → RMA solicitado → equipo nuevo en almacén ----------
const EST_RMA = ['Ticket generado', 'RMA solicitado', 'Equipo en almacén', 'Cerrado'];
app.get('/api/rma', auth, rol('coord', 'tec', 'soporte'), (req, res) => ok(res, { rma: mios(req, db.rma).slice().reverse(), estados: EST_RMA }));
app.post('/api/rma', auth, rol('coord', 'tec'), (req, res) => {
  const b = req.body || {}, r = servDe(req, b.folio); if (r.err) return bad(res, ...r.err);
  const serie = nm(b.serieFalla).replace(/\s+/g, ''); if (!serie) return bad(res, 400, 'Escribe la serie del equipo con falla');
  if (!t(b.falla)) return bad(res, 400, 'Describe la falla');
  if (db.rma.some(x => x.serieFalla === serie && x.estado !== 'Cerrado')) return bad(res, 409, 'Esa serie ya tiene un RMA abierto');
  const estado = req.u.rol === 'coord' && EST_RMA.includes(t(b.estado)) ? t(b.estado) : 'Ticket generado', ahora = Date.now();
  db.rma.push({ id: crypto.randomBytes(5).toString('hex'), tecnico: deQuien(req, b), folio: r.s ? r.s.folio : '', cliente: r.s ? r.s.cliente : t(b.cliente).slice(0, 80),
    serieFalla: serie, imei: t(b.imei).slice(0, 20), falla: t(b.falla).slice(0, 400), ticket: t(b.ticket).slice(0, 40), numRma: t(b.numRma).slice(0, 40), serieNueva: '', notas: t(b.notas).slice(0, 400),
    estado, historial: [{ estado, por: req.u.nombre, en: ahora }], creadoEn: ahora, cambioEn: ahora });
  // El equipo con falla sale como dañado del almacén si estaba dado de alta
  (db.inventario || []).forEach(i => { if (nm(i.serie) === serie && ['Disponible', 'Instalado'].includes(i.estado)) i.estado = 'Dañado'; });
  save(); ok(res);
});
app.put('/api/rma/:id', auth, rol('coord'), (req, res) => {
  const x = db.rma.find(v => v.id === req.params.id), b = req.body || {}; if (!x) return bad(res, 404, 'RMA no encontrado');
  ['ticket', 'numRma', 'notas', 'falla'].forEach(k => { if (b[k] !== undefined) x[k] = t(b[k]).slice(0, 400); });
  if (b.serieNueva !== undefined) x.serieNueva = nm(b.serieNueva).replace(/\s+/g, '');
  const e = t(b.estado);
  if (e && EST_RMA.includes(e) && e !== x.estado) { x.estado = e; x.cambioEn = Date.now(); x.historial.push({ estado: e, por: req.u.nombre, en: x.cambioEn }); }
  let agregado = false;
  if (t(b.asignarA) && x.serieNueva && ['Equipo en almacén', 'Cerrado'].includes(x.estado) && !db.inventario.some(i => nm(i.serie) === x.serieNueva && i.estado === 'Disponible')) {
    db.inventario.push({ id: crypto.randomBytes(5).toString('hex'), tecnico: t(b.asignarA), tipo: 'GO9', descripcion: 'Reemplazo RMA ' + (x.numRma || x.serieFalla), serie: x.serieNueva, cantidad: 1, estado: 'Disponible', creadoEn: Date.now(), por: req.u.nombre });
    x.asignadoA = t(b.asignarA); agregado = true;
  }
  save(); ok(res, { agregado });
});
app.delete('/api/rma/:id', auth, rol('coord'), (req, res) => { db.rma = db.rma.filter(v => v.id !== req.params.id); save(); ok(res); });

// ---------- Espacio usado en la base de datos (para no llenar el plan gratuito) ----------
app.get('/api/espacio', auth, rol('coord'), async (req, res) => {
  const limite = (parseInt(process.env.DB_LIMITE_MB, 10) || 500) * 1048576;
  try {
    if (USE_PG) {
      const r = await pool.query(`SELECT pg_database_size(current_database())::bigint AS total, (SELECT COALESCE(SUM(octet_length(datos)),0) FROM ${P}pdfs)::bigint AS archivos, (SELECT COUNT(*) FROM ${P}pdfs)::int AS n`);
      const x = r.rows[0]; return ok(res, { usado: +x.total, archivos: +x.archivos, nArchivos: x.n, limite, servicios: db.servicios.length });
    }
    let archivos = 0, n = 0; try { for (const f of fs.readdirSync(ODS)) { archivos += fs.statSync(path.join(ODS, f)).size; n++; } } catch (e) {}
    ok(res, { usado: archivos, archivos, nArchivos: n, limite, servicios: db.servicios.length, local: true });
  } catch (e) { bad(res, 500, 'No se pudo medir el espacio: ' + e.message); }
});

// ---------- Despertador: una consulta ligera a la base para que el proveedor gratuito no la pause por inactividad ----------
app.get('/api/ping', async (req, res) => {
  try { if (USE_PG) await pool.query('select 1'); res.set('Cache-Control', 'no-store'); ok(res, { ts: Date.now() }); }
  catch (e) { bad(res, 503, 'Base de datos no disponible: ' + e.message); }
});

// ---------- Bases de MyGeotab: varias bases (una por cliente), con la contraseña guardada cifrada ----------
const claveCifrado = () => crypto.createHash('sha256').update(process.env.CIFRADO_KEY || SECRET || 'adf').digest();
function cifra(txt) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', claveCifrado(), iv), e = Buffer.concat([c.update(String(txt), 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map(x => x.toString('base64')).join('.'); }
function descifra(v) { const [iv, tag, e] = String(v).split('.').map(x => Buffer.from(x, 'base64')), d = crypto.createDecipheriv('aes-256-gcm', claveCifrado(), iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); }
const cuenta = () => db.config.geotabCuenta || null;   // tu propia cuenta de MyGeotab, usada para todas las bases
const credDe = b => b.user && b.pass ? { user: b.user, password: descifra(b.pass) } : cuenta() ? { user: cuenta().user, password: descifra(cuenta().pass) } : null;
const basePublica = b => ({ id: b.id, nombre: b.nombre, database: b.database, server: b.server, propia: !!(b.user && b.pass), activo: b.activo !== false, creadoEn: b.creadoEn });
function todasLasBases() {   // las dadas de alta en la plataforma, más la de las variables de Render si existe
  const l = db.geotabBases.filter(b => b.activo !== false && credDe(b)).map(b => ({ id: b.id, nombre: b.nombre, cfg: () => ({ server: b.server, database: b.database, ...credDe(b) }) }));
  const env = geotabCfg(); if (env && !db.geotabBases.some(x => nm(x.database) === nm(env.database))) l.unshift({ id: 'env', nombre: env.database, cfg: () => env });
  return l;
}
const limpiaServer = v => t(v).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
app.get('/api/geotab/bases', auth, rol('coord'), (req, res) => ok(res, { bases: db.geotabBases.map(basePublica), cuenta: cuenta() ? { user: cuenta().user } : null, env: geotabCfg() ? geotabCfg().database : '' }));
// Guarda tu cuenta de MyGeotab; se prueba contra la primera base que escribas
app.put('/api/geotab/cuenta', auth, rol('coord'), async (req, res) => {
  const b = req.body || {}, user = t(b.user), password = String(b.password || ''), prueba = t(b.database) || (db.geotabBases[0] || {}).database;
  if (!user || !password) return bad(res, 400, 'Escribe tu usuario (correo) y contraseña de MyGeotab');
  if (prueba) { try { await probar({ server: limpiaServer(b.server) || 'my.geotab.com', database: prueba, user, password }); } catch (e) { return bad(res, 400, `MyGeotab no aceptó la cuenta en la base "${prueba}": ` + e.message); } }
  db.config.geotabCuenta = { user, pass: cifra(password) };
  Object.keys(cacheSalud).forEach(k => delete cacheSalud[k]); save(); ok(res);
});
app.delete('/api/geotab/cuenta', auth, rol('coord'), (req, res) => { delete db.config.geotabCuenta; save(); ok(res); });
app.post('/api/geotab/bases', auth, rol('coord'), async (req, res) => {
  const b = req.body || {}, database = t(b.database), server = limpiaServer(b.server) || 'my.geotab.com';
  if (!database) return bad(res, 400, 'Escribe el nombre de la base de datos');
  if (db.geotabBases.some(x => nm(x.database) === nm(database))) return bad(res, 409, 'Esa base ya está dada de alta');
  const propia = t(b.user) && b.password, cred = propia ? { user: t(b.user), password: String(b.password) } : cuenta() ? { user: cuenta().user, password: descifra(cuenta().pass) } : null;
  if (!cred) return bad(res, 400, 'Primero guarda tu cuenta de MyGeotab');
  try { await probar({ server, database, ...cred }); } catch (e) { return bad(res, 400, `MyGeotab no dejó entrar a "${database}": ` + e.message); }
  db.geotabBases.push({ id: crypto.randomBytes(5).toString('hex'), nombre: (t(b.nombre) || database).slice(0, 60), database, server, ...(propia ? { user: cred.user, pass: cifra(cred.password) } : {}), activo: true, creadoEn: Date.now() });
  save(); ok(res);
});
app.put('/api/geotab/bases/:id', auth, rol('coord'), (req, res) => {
  const x = db.geotabBases.find(v => v.id === req.params.id), b = req.body || {}; if (!x) return bad(res, 404, 'Base no encontrada');
  if (t(b.nombre)) x.nombre = t(b.nombre).slice(0, 60);
  if (b.activo !== undefined) x.activo = !!b.activo;
  delete cacheSalud[x.id]; save(); ok(res);
});
app.delete('/api/geotab/bases/:id', auth, rol('coord'), (req, res) => { db.geotabBases = db.geotabBases.filter(v => v.id !== req.params.id); delete cacheSalud[req.params.id]; save(); ok(res); });

// ---------- Salud de equipos: lee cada base de MyGeotab cada 60 minutos ----------
const cacheSalud = {}, leyendoSalud = {};
async function leerBase(b, forzar) {
  const c = cacheSalud[b.id];
  if (c && !forzar && Date.now() - c.t < 60 * 60e3) return c;
  if (c && forzar && Date.now() - c.t < 5 * 60e3) return c;
  leyendoSalud[b.id] = leyendoSalud[b.id] || (async () => {
    try { const r = await leerFlota(b.cfg()); return cacheSalud[b.id] = { t: Date.now(), unidades: r.unidades, camaras: r.camaras, errorCamaras: r.errorCamaras, error: '' }; }
    catch (e) { console.error('Geotab', b.nombre + ':', e.message); return cacheSalud[b.id] = { t: Date.now(), unidades: (c && c.unidades) || [], camaras: (c && c.camaras) || [], errorCamaras: '', error: e.message }; }
    finally { delete leyendoSalud[b.id]; }
  })();
  return leyendoSalud[b.id];
}
app.get('/api/salud', auth, rol('coord', 'soporte'), async (req, res) => {
  const bases = todasLasBases();
  if (!bases.length) return ok(res, { configurado: false });
  const sel = t(req.query.base), elegidas = sel && sel !== 'todas' ? bases.filter(b => b.id === sel) : bases;
  const r = await Promise.all(elegidas.map(b => leerBase(b, req.query.forzar === '1')));
  const resumen = bases.map(b => { const c = cacheSalud[b.id]; return { id: b.id, nombre: b.nombre, total: c ? c.unidades.length : null, camaras: c && c.camaras ? c.camaras.length : null, error: c ? c.error : '', errorCamaras: c ? c.errorCamaras || '' : '', actualizado: c ? c.t : null }; });
  ok(res, { configurado: true, bases: resumen, base: sel || 'todas', actualizado: Math.min(...r.map(x => x.t)),
    unidades: elegidas.flatMap((b, i) => r[i].unidades.map(u => ({ ...u, base: b.nombre }))).sort((a, b) => (b.dias ?? 1e9) - (a.dias ?? 1e9)),
    camaras: elegidas.flatMap((b, i) => (r[i].camaras || []).map(c => ({ ...c, base: b.nombre }))).sort((a, b) => (b.dias ?? 1e9) - (a.dias ?? 1e9)) });
});

// ---------- ODS en PDF ----------
const MOT = L.MOTIVOS, ELEC = L.ELEC;
let CY = BRAND;
function band(d, txt) {
  if (d.y > 690) d.addPage(); d.y += 6; const y = d.y;
  d.rect(40, y, 532, 18).fill(CY); d.fillColor('#fff').font('Helvetica-Bold').fontSize(10).text(txt, 40, y + 5, { width: 532, align: 'center' });
  d.fillColor('#111'); d.x = 40; d.y = y + 26;
}
function row(d, a) {
  if (d.y > 720) d.addPage(); const y = d.y, w = 532 / a.length; let e = y + 24;
  a.forEach(([l, v], i) => {
    const x = 40 + i * w;
    d.font('Helvetica').fontSize(7.5).fillColor('#666').text(l, x, y, { width: w - 8, lineBreak: false });
    d.fontSize(10).fillColor('#111').text(t(v) || ' ', x, y + 10, { width: w - 10 }); e = Math.max(e, d.y);
  });
  a.forEach((_, i) => { const x = 40 + i * (532 / a.length); d.moveTo(x, e + 1).lineTo(x + w - 8, e + 1).lineWidth(.4).strokeColor('#111').stroke(); });
  d.x = 40; d.y = e + 9;
}
const COL_EST = { 'Bien': '#15803d', 'Regular': '#b45309', 'Mal': '#b91c1c', 'N/A': '#64748b' };
function bloqueCheck(d, s) {
  if (!s.chk || !Object.keys(s.chk).length) return;
  if (d.y > 600) d.addPage();
  band(d, 'INSPECCIÓN DE LA UNIDAD');
  const r = L.resumenCheck(s.chk);
  row(d, [['Odómetro (km)', s.odometro ? Number(s.odometro).toLocaleString('es-MX') : ''], ['Nivel de combustible', s.combustible], ['Resultado', `${r.bien} bien · ${r.regular} regular · ${r.mal} mal`]]);
  const grupos = []; Object.entries(s.chk).forEach(([k, v]) => { const i = k.indexOf('|'), g = k.slice(0, i), it = k.slice(i + 1); let o = grupos.find(x => x.g === g); if (!o) grupos.push(o = { g, l: [] }); o.l.push([it, v]); });
  const rh = 14, cw = 266;
  grupos.forEach(G => {
    const filas = Math.ceil(G.l.length / 2);
    if (d.y + 16 + rh * Math.min(filas, 2) > 735) d.addPage();
    const y0 = d.y; d.rect(40, y0, 532, 14).fill('#e2e8f0'); d.fillColor('#111').font('Helvetica-Bold').fontSize(8.5).text(G.g, 46, y0 + 3.5, { lineBreak: false });
    d.y = y0 + 14;
    for (let i = 0; i < G.l.length; i += 2) {
      if (d.y + rh > 740) d.addPage();
      const y = d.y;
      G.l.slice(i, i + 2).forEach(([it, v], j) => {
        const x = 40 + j * cw;
        if (v === 'Mal') d.rect(x, y, cw - 6, rh).fill('#fee2e2');
        d.rect(x, y, cw - 6, rh).lineWidth(.4).strokeColor('#94a3b8').stroke();
        d.font('Helvetica').fontSize(8).fillColor('#111').text(it, x + 4, y + 3.5, { width: cw - 70, lineBreak: false });
        d.font('Helvetica-Bold').fontSize(8).fillColor(COL_EST[v] || '#111').text(v, x + cw - 62, y + 3.5, { width: 52, align: 'right', lineBreak: false });
      });
      d.y = y + rh;
    }
    d.y += 4;
  });
  d.x = 40;
  if (s.obsCheck) row(d, [['Observaciones de la inspección', s.obsCheck]]);
}
function tablaElec(d, s) {
  if (!s.elec) return;
  if (d.y > 430) d.addPage();
  band(d, 'PARTES ELÉCTRICAS FUNCIONANDO');
  const x0 = 40, y0 = d.y, w1 = 215, w2 = 36, rh = 15, wt = w1 + 3 * w2;
  d.rect(x0, y0, wt, rh).fill('#4DB6E8'); d.fillColor('#fff').font('Helvetica-Bold').fontSize(8).text('Descripción', x0 + 4, y0 + 4, { width: w1, lineBreak: false });
  ['Sí', 'No', 'N/A'].forEach((h, i) => d.text(h, x0 + w1 + i * w2, y0 + 4, { width: w2, align: 'center', lineBreak: false }));
  ELEC.forEach((it, i) => {
    const y = y0 + rh * (i + 1);
    d.rect(x0, y, wt, rh).lineWidth(.5).strokeColor('#111').stroke();
    [w1, w1 + w2, w1 + 2 * w2].forEach(dx => d.moveTo(x0 + dx, y).lineTo(x0 + dx, y + rh).stroke());
    d.font('Helvetica').fontSize(8).fillColor('#111').text(it, x0 + 4, y + 4, { width: w1 - 6, lineBreak: false });
    const c = { 'Sí': 0, 'No': 1, 'N/A': 2 }[s.elec[it]];
    if (c !== undefined) d.font('Helvetica-Bold').fontSize(9).text('X', x0 + w1 + c * w2, y + 3.5, { width: w2, align: 'center', lineBreak: false });
  });
  const bx = x0 + wt + 16, bw = 532 - wt - 16, bh = rh * ELEC.length;
  d.font('Helvetica').fontSize(9).fillColor('#111').text('Observaciones', bx, y0 + 2, { width: bw, lineBreak: false });
  d.rect(bx, y0 + 16, bw, bh - 2).lineWidth(.5).strokeColor('#111').stroke();
  d.fontSize(9).text(t(s.obsElec), bx + 5, y0 + 21, { width: bw - 10, height: bh - 12 });
  d.x = 40; d.y = y0 + rh * (ELEC.length + 1) + 12;
}

// ODS con el diseño de la orden de servicio de la flotilla (formato Word de AT&T): 4 hojas
const ATT_CY = '#00BFFF', ATT_LOGO = path.join(__dirname, 'public', 'ods-logo-att.png'), ODS_VEH = path.join(__dirname, 'public', 'ods-vehiculo.jpg');
const NOTA_ODS = 'Nota: Recuerda que antes de concluir tu visita, es necesario comunicarte a Call Center para que nuestro cliente responda la encuesta de satisfacción. Posteriormente debes compartir el estatus de tu visita al ejecutivo. CC: 55-7100-2854. Soporte Técnico CLIENTE comunicarse al 01 800 211 4012';
const leeSiExiste = f => { try { return fs.existsSync(f) ? fs.readFileSync(f) : null; } catch (e) { return null; } };
function attBand(d, txt, y) { d.rect(30, y, 552, 20).fill(ATT_CY); d.fillColor('#111').font('Helvetica').fontSize(10).text(txt, 30, y + 6, { width: 552, align: 'center', lineBreak: false }); return y + 30; }
function attCampo(d, label, v, x, y, w) {
  d.font('Helvetica').fontSize(8).fillColor('#111').text(label, x, y, { width: w, lineBreak: false });
  d.fontSize(10).text(t(v) || ' ', x + 4, y + 13, { width: w - 8, lineBreak: false, ellipsis: true });
  d.moveTo(x, y + 27).lineTo(x + w, y + 27).lineWidth(.6).strokeColor('#111').stroke();
  return y + 40;
}
function attFoto(d, buf, x, y, w, h, borde = true) {
  if (borde) d.rect(x, y, w, h).lineWidth(.6).strokeColor('#111').stroke();
  if (buf) try { d.image(buf, x + 3, y + 3, { fit: [w - 6, h - 6], align: 'center', valign: 'center' }); } catch (e) { d.font('Helvetica').fontSize(7).fillColor('#a00').text('(imagen no compatible)', x + 4, y + 4, { width: w - 8 }); }
}
function attEvidencias(d, titulo, fotos, y) {
  if (!fotos.length) return y;
  if (y > 600) { d.addPage(); y = 30; }
  y = attBand(d, titulo, y);
  const cw = 184, ch = 135;
  fotos.forEach((f, i) => {
    const c = i % 3; if (c === 0 && i) y += ch + 10;
    if (c === 0 && y + ch > 745) { d.addPage(); y = 30; }
    attFoto(d, f.buffer, 30 + c * cw, y, cw - 8, ch, false);
  });
  return y + ch + 18;
}
function renderODS(d, s, files, b, C, logo, F) {
  const logoAtt = leeSiExiste(ATT_LOGO) || logo, veh = leeSiExiste(ODS_VEH), uno = k => (files[k] || [])[0];
  // Hoja 1: encabezado, motivo y datos generales
  if (logoAtt) try { d.image(logoAtt, 30, 22, { height: 46 }); } catch (e) {}
  d.fillColor('#111').font('Helvetica').fontSize(13).text('Orden de servicio de la flotilla', 200, 34, { width: 300, lineBreak: false });
  const par = (l, v, x, y) => { d.font('Helvetica').fontSize(8.5).fillColor('#111').text(l, x, y, { lineBreak: false }); d.text(t(v), x + d.widthOfString(l) + 10, y, { width: 200, lineBreak: false, ellipsis: true }); };
  par('Proveedor:', s.proveedor, 30, 96); par('Folio acuerdo:', s.folio, 330, 96);
  par('Instalador:', s.instalador, 30, 128); par('Fecha de visita:', s.fecha, 330, 128);
  let y = attBand(d, 'MOTIVO DE LA VISITA', 158);
  L.MOTIVOS.forEach((m, i) => {
    const x = 45 + (i % 4) * 132, yy = y + Math.floor(i / 4) * 26;
    d.font('Helvetica').fontSize(8.5).fillColor('#111').text(m, x, yy + 3, { width: 72, lineBreak: false });
    d.rect(x + 76, yy, 34, 14).lineWidth(.6).strokeColor('#111').stroke();
    if (s.motivo === m) d.font('Helvetica').fontSize(9).text('X', x + 76, yy + 3, { width: 34, align: 'center', lineBreak: false });
  });
  y += 64;
  d.font('Helvetica').fontSize(8.5).fillColor('#111').text('Instalación accesorios:', 45, y, { lineBreak: false });
  d.text([s.camara === 'Sí' ? 'Cámara' : '', s.accesorios].filter(Boolean).join(', '), 160, y, { width: 380, lineBreak: false, ellipsis: true });
  d.moveTo(155, y + 12).lineTo(545, y + 12).lineWidth(.6).strokeColor('#111').stroke();
  y = attBand(d, 'DATOS GENERALES', y + 30);
  [['Nombre del cliente:', s.cliente], ['Razón Social:', s.razon], ['Lugar de atención:', s.lugar], ['Nombre de quien recibe al técnico:', s.recibe], ['Números de contacto:', s.contacto], ['Ciudad:', s.ciudad], ['Estado:', s.edo]]
    .forEach(([l, v]) => { y = attCampo(d, l, v, 42, y, 510) + 2; });

  // Hoja 2: dispositivo Geotab y cámara
  d.addPage(); y = attBand(d, 'DATOS GENERALES DEL DISPOSITIVO GEOTAB', 30);
  let yl = y + 6; [['Serie:', s.serie], ['IMEI:', s.imei], ['Arnés:', s.arnes]].forEach(([l, v]) => { yl = attCampo(d, l, v, 45, yl, 255); });
  d.font('Helvetica').fontSize(8).fillColor('#111').text('Foto del adherible:', 325, y + 8, { lineBreak: false });
  attFoto(d, uno('foto_adherible') && uno('foto_adherible').buffer, 325, y + 22, 245, 120);
  y = Math.max(yl, y + 150);
  d.font('Helvetica').fontSize(8).fillColor('#111').text('Comentario del técnico:', 48, y, { lineBreak: false });
  d.rect(48, y + 12, 522, 56).lineWidth(.6).strokeColor('#111').stroke();
  d.fontSize(9).text(t(s.comentario), 54, y + 18, { width: 510, height: 46, ellipsis: true });
  y = attBand(d, 'DATOS CAMARA', y + 82);
  yl = y + 26; [['Serie:', s.camSerie], ['Número de SIM', s.sim]].forEach(([l, v]) => { yl = attCampo(d, l, v, 45, yl, 255); });
  d.font('Helvetica').fontSize(8).fillColor('#111').text('Foto del IMEI y SIM cámara', 325, y + 8, { lineBreak: false });
  attFoto(d, uno('foto_imei_camara') && uno('foto_imei_camara').buffer, 325, y + 22, 245, 120);
  y = Math.max(yl, y + 150);
  const otros = F.campos.filter(c => c.on && !['serie', 'imei', 'sim', 'placas', 'vin', 'camSerie'].includes(c.k) && t(s[c.k]));
  if (otros.length) { y = attBand(d, 'OTROS DATOS', y + 4) + 4; for (let i = 0; i < otros.length; i += 2) { const yy = y; otros.slice(i, i + 2).forEach((c, j) => { y = attCampo(d, c.label + ':', s[c.k], 45 + j * 280, yy, 245); }); } }

  // Hoja 3: vehículo, partes eléctricas y observaciones
  d.addPage(); y = attBand(d, 'DATOS GENERALES DEL VEHÍCULO', 30);
  const caja = (l, v, lx, bx, yy, w) => { d.font('Helvetica').fontSize(8.5).fillColor('#111').text(l, lx, yy + 3, { lineBreak: false }); d.rect(bx, yy, w, 15).lineWidth(.6).strokeColor('#111').stroke(); d.fontSize(8.5).text(t(v), bx + 4, yy + 4, { width: w - 8, lineBreak: false, ellipsis: true }); };
  caja('Marca:', s.vMarca, 55, 105, y + 2, 160); caja('Modelo:', [s.vModelo, s.vAnio].filter(Boolean).join(' '), 55, 105, y + 17, 160); caja('Tipo:', s.vTipo, 55, 105, y + 32, 160);
  caja('VIN:', s.vin, 305, 350, y + 4, 160); caja('Placas:', s.placas, 305, 350, y + 19, 160);
  if (veh) try { d.image(veh, 135, y + 62, { fit: [340, 218], align: 'center' }); } catch (e) {}
  y += 300;
  const x0 = 48, w1 = 182, w2 = 32, rh = 15, wt = w1 + 3 * w2;
  d.rect(x0, y, wt, rh).fill(ATT_CY); d.fillColor('#fff').font('Helvetica').fontSize(8).text('Partes eléctricas funcionando', x0, y + 4, { width: wt, align: 'center', lineBreak: false });
  d.rect(x0, y + rh, wt, rh).fill(ATT_CY); d.fillColor('#fff').text('Descripción', x0, y + rh + 4, { width: w1, align: 'center', lineBreak: false });
  ['Sí', 'No', 'N/A'].forEach((h, i) => d.text(h, x0 + w1 + i * w2, y + rh + 4, { width: w2, align: 'center', lineBreak: false }));
  ELEC.forEach((it, i) => {
    const yy = y + rh * (i + 2);
    d.rect(x0, yy, wt, rh).lineWidth(.5).strokeColor('#111').stroke();
    [w1, w1 + w2, w1 + 2 * w2].forEach(dx => d.moveTo(x0 + dx, yy).lineTo(x0 + dx, yy + rh).stroke());
    d.font('Helvetica').fontSize(7.5).fillColor('#111').text(it, x0 + 3, yy + 4, { width: w1 - 6, lineBreak: false, ellipsis: true });
    const c = { 'Sí': 0, 'No': 1, 'N/A': 2 }[(s.elec || {})[it]];
    if (c !== undefined) d.fontSize(8.5).text('X', x0 + w1 + c * w2, yy + 3.5, { width: w2, align: 'center', lineBreak: false });
  });
  const bx = x0 + wt + 22, bw = 570 - bx, bh = rh * (ELEC.length + 2) - 16;
  d.font('Helvetica').fontSize(8.5).fillColor('#111').text('Observaciones', bx, y + 2, { lineBreak: false });
  d.rect(bx, y + 16, bw, bh).lineWidth(.6).strokeColor('#111').stroke();
  d.fontSize(8.5).text(t(s.obsElec), bx + 6, y + 22, { width: bw - 12, height: bh - 12, ellipsis: true });

  // Hoja 4: firmas, nota y evidencias del vehículo
  d.addPage(); y = 34;
  [[dataImg(b.firmaCliente), 'Nombre y firma de conformidad del cliente', b.nombreCliente || s.recibe], [dataImg(b.firmaTecnico), 'Nombre y firma del técnico', s.tecnico]].forEach(([img, l, n], i) => {
    const x = 70 + i * 260, w = 210;
    if (img) try { d.image(img, x + 25, y, { fit: [160, 64], align: 'center', valign: 'bottom' }); } catch (e) {}
    d.font('Helvetica').fontSize(8.5).fillColor('#111').text(t(n), x, y + 70, { width: w, align: 'center', lineBreak: false, ellipsis: true });
    d.moveTo(x, y + 82).lineTo(x + w, y + 82).lineWidth(.6).strokeColor('#111').stroke();
    d.fontSize(7).text(l, x, y + 86, { width: w, align: 'center', lineBreak: false });
  });
  y += 112;
  d.font('Helvetica').fontSize(7).fillColor('#111').text(NOTA_ODS, 60, y, { width: 492, align: 'center', underline: true }); y = d.y + 4;
  if (s.firmaInfo) { d.fillColor('#555').text('Firma del cliente capturada de forma remota mediante link seguro el ' + new Date(s.firmaInfo.ts).toLocaleString('es-MX', { timeZone: 'America/Mexico_City' }) + '.', 60, y, { width: 492, align: 'center' }); y = d.y + 2; }
  if (C.nota) { d.fillColor('#555').text(C.nota, 60, y, { width: 492, align: 'center' }); y = d.y; }
  if (F.fotos !== false) {
    const de = ks => ks.flatMap(k => files[k] || []);
    const otras = Object.keys(files).filter(k => !['foto_adherible', 'foto_imei_camara', 'foto_antes', 'foto_vin', 'foto_despues', 'foto_tablero'].includes(k));
    y = attEvidencias(d, 'EVIDENCIAS DEL VEHICULO ANTES', de(['foto_antes', 'foto_vin']), y + 16);
    attEvidencias(d, 'EVIDENCIAS DEL VEHICULO DESPUES', de(['foto_despues', 'foto_tablero', ...otras]), y);
  }
}

async function creaPdf(s, pintar) {
  const C = conf(); let logo = null;
  try { logo = await blobGet('logo_marca'); } catch (e) {}
  if (!logo && fs.existsSync(LOGO)) logo = fs.readFileSync(LOGO);
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'LETTER', margin: 40, bufferPages: true }), chunks = [];
      doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
      pintar(doc, C, logo);
      const rg = doc.bufferedPageRange(), gen = new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' });
      for (let i = 0; i < rg.count; i++) {
        doc.switchToPage(i); const mb = doc.page.margins.bottom; doc.page.margins.bottom = 0;
        doc.font('Helvetica').fontSize(8).fillColor('#888').text(`${s.folio}  ·  Página ${i + 1} de ${rg.count}  ·  Generado el ${gen}`, 40, 760, { width: 532, align: 'center', lineBreak: false });
        doc.page.margins.bottom = mb;
      }
      doc.end();
    } catch (e) { reject(e); }
  });
}
const renderPdf = (s, files, b) => creaPdf(s, (doc, C, logo) => renderODS(doc, s, files, b, C, logo, fmtDe(s)));
// PDF aparte: solo la inspección de la unidad
function renderChk(d, s, C, logo, F) {
  CY = C.color;
  if (F.logo && logo) { try { d.image(logo, 40, 26, { height: 38 }); } catch (e) {} }
  d.fillColor('#111').font('Helvetica-Bold').fontSize(16).text('Checklist de inspección de la unidad', 40, 32, { width: 532, align: 'center' });
  if (C.empresa) d.font('Helvetica').fontSize(9).fillColor('#666').text(C.empresa, 40, 53, { width: 532, align: 'center' });
  d.moveTo(40, 69).lineTo(572, 69).lineWidth(1.2).strokeColor(CY).stroke();
  d.y = 78; d.x = 40;
  row(d, [['Folio', s.folio], ['Fecha de visita', `${s.fecha} ${s.hora || ''}`], ['Técnico', s.tecnico]]);
  row(d, [['Cliente', s.cliente], ['Placas', s.placas], ['Número económico', s.economico]]);
  row(d, [['Vehículo', [s.vMarca, s.vModelo, s.vAnio].filter(Boolean).join(' ')], ['VIN', s.vin]]);
  bloqueCheck(d, s);
  if (d.y > 640) d.addPage(); d.y += 24;
  const y = d.y; d.moveTo(40, y + 40).lineTo(280, y + 40).lineWidth(.5).strokeColor('#111').stroke();
  d.font('Helvetica').fontSize(10).fillColor('#111').text(t(s.tecnico), 40, y + 44, { width: 240 }); d.fontSize(7.5).fillColor('#666').text('Técnico que realizó la inspección', 40, y + 58, { width: 240 });
  if (C.nota) d.font('Helvetica').fontSize(7.5).fillColor('#555').text(C.nota, 40, y + 90, { width: 532 });
}
const agrupa = l => (l || []).reduce((o, f) => ((o[f.fieldname] = o[f.fieldname] || []).push(f), o), {});
const uidDe = s => s.uid || (s.uid = crypto.randomBytes(6).toString('hex'));
async function cierraConPdf(s, files, b) {
  const buf = await renderPdf(s, files, b);
  const nombre = `ODS_${s.folio.replace(/[^\w-]/g, '')}_${crypto.randomBytes(12).toString('hex')}.pdf`;
  await blobPut(nombre, buf);
  await blobDel(s.urlDoc ? s.urlDoc.replace('/ods/', '') : '');
  await blobDel(s.urlChk ? s.urlChk.replace('/ods/', '') : ''); s.urlChk = '';
  if (s.chk && Object.keys(s.chk).length) {
    const nc = `CHK_${s.folio.replace(/[^\w-]/g, '')}_${crypto.randomBytes(12).toString('hex')}.pdf`;
    await blobPut(nc, await creaPdf(s, (doc, C, logo) => renderChk(doc, s, C, logo, fmtDe(s)))); s.urlChk = '/ods/' + nc;
  }
  s.urlDoc = '/ods/' + nombre; s.estatus = 'Completado'; s.completadoEn = Date.now();
  if (!s.terminadoEn) s.terminadoEn = s.completadoEn;
}
const nuevoToken = s => { s.firmaToken = crypto.randomBytes(24).toString('hex'); s.firmaExp = Date.now() + 7 * 864e5; return '/firmar/' + s.firmaToken; };

app.post('/api/generar-ods', auth, rol('tec', 'coord'), up.any(), async (req, res) => {
  try {
    const b = req.body, s = db.servicios.find(x => nm(x.folio) === nm(b.folioAcuerdo));
    if (!s) return bad(res, 404, 'Folio no encontrado');
    if (req.u.rol === 'tec' && nm(s.tecnico) !== nm(req.u.nombre)) return bad(res, 403, 'Ese servicio no está asignado a ti');
    if (s.estatus === 'Completado' && req.u.rol === 'tec') return bad(res, 409, 'Esta orden ya fue firmada y cerrada');
    if (s.firmando) return bad(res, 409, 'Esta orden se está firmando en este momento');
    const C = conf(), F = fmtDe(s), falta = F.campos.filter(c => c.on && c.req && !t(b[c.k]));
    if (falta.length) return bad(res, 400, 'Falta: ' + falta.map(c => c.label).join(', '));
    if (C.arneses.length && !t(b.arnes)) return bad(res, 400, 'Falta: Arnés utilizado');
    if (!dataImg(b.firmaTecnico)) return bad(res, 400, 'Falta la firma del técnico');
    s.formato = F.id;
    F.campos.forEach(c => { if (c.on) s[c.k] = c.k === 'placas' ? t(b[c.k]).toUpperCase() : t(b[c.k]); });
    s.arnes = t(b.arnes).slice(0, 80); s.comentario = t(b.comentarioTecnico);
    if (s.vin) s.vin = L.vinNormal(s.vin).slice(0, 17);
    s.vMarca = t(b.vMarca).slice(0, 40); s.vModelo = t(b.vModelo).slice(0, 40); s.vAnio = parseInt(b.vAnio, 10) || ''; s.vTipo = t(b.vTipo).slice(0, 60);
    if (F.elec) { const e = {}; ELEC.forEach((it, i) => { const v = t(b['elec_' + i]); if (['Sí', 'No', 'N/A'].includes(v)) e[it] = v; }); s.elec = e; s.obsElec = t(b.obsElec); }
    else { delete s.elec; delete s.obsElec; }
    if (F.check) {
      const chk = {}; C.checklist.forEach((g, gi) => g.items.forEach((it, ii) => { const v = t(b[`chk_${gi}_${ii}`]); if (L.ESTADOS_CHECK.includes(v)) chk[g.g + '|' + it] = v; }));
      s.chk = chk; s.obsCheck = t(b.obsCheck).slice(0, 600); s.odometro = t(b.odometro).replace(/[^\d]/g, '').slice(0, 9); s.combustible = L.COMBUSTIBLE.includes(t(b.combustible)) ? t(b.combustible) : '';
    } else { delete s.chk; delete s.obsCheck; delete s.odometro; delete s.combustible; }
    s.terminadoEn = Date.now();
    // Lo instalado sale del almacén del técnico (si la serie, IMEI o SIM estaban dados de alta)
    const usados = [s.serie, s.imei, s.sim].map(nm).filter(Boolean);
    (db.inventario || []).forEach(i => { if (i.serie && i.estado === 'Disponible' && usados.includes(nm(i.serie))) Object.assign(i, { estado: 'Instalado', folio: s.folio, instaladoEn: Date.now() }); });
    const files = agrupa(req.files), firmaC = dataImg(b.firmaCliente);
    await borraArchivos({ fotosMeta: s.fotosMeta, firmaTecBlob: s.firmaTecBlob }); s.fotosMeta = []; s.firmaTecBlob = '';
    if (firmaC) {
      await cierraConPdf(s, files, b); s.firmaToken = null; delete s.firmaInfo;
      save(); return ok(res, { descargaUrl: s.urlDoc, chkUrl: s.urlChk || '', folio: s.folio, contacto: s.contacto, cliente: s.cliente });
    }
    // El cliente no está: se guardan fotos y firma del técnico, y se genera un link para que firme desde su celular
    const uid = uidDe(s); let n = 0; s.fotosMeta = [];
    for (const campo of Object.keys(files)) for (const f of files[campo]) { const nombre = `fp_${uid}_${n++}.jpg`; await blobPut(nombre, f.buffer); s.fotosMeta.push({ campo, nombre }); }
    s.firmaTecBlob = `ft_${uid}.png`; await blobPut(s.firmaTecBlob, dataImg(b.firmaTecnico));
    s.nombreCliente = t(b.nombreCliente);
    s.estatus = 'Pendiente de firma'; const firmaUrl = nuevoToken(s);
    save(); ok(res, { pendienteFirma: true, firmaUrl, folio: s.folio, contacto: s.contacto });
  } catch (e) { console.error(e); bad(res, 500, 'No se pudo generar la orden: ' + e.message); }
});

// ---------- Link de firma remota del cliente ----------
app.post('/api/servicios/:folio/link-firma', auth, rol('tec', 'coord'), (req, res) => {
  const s = db.servicios.find(x => nm(x.folio) === nm(req.params.folio));
  if (!s || (req.u.rol === 'tec' && nm(s.tecnico) !== nm(req.u.nombre))) return bad(res, 404, 'Servicio no encontrado');
  if (s.estatus !== 'Pendiente de firma') return bad(res, 400, 'Esta orden no está esperando firma');
  const firmaUrl = (s.firmaToken && Date.now() < s.firmaExp) ? '/firmar/' + s.firmaToken : nuevoToken(s);
  save(); ok(res, { firmaUrl, folio: s.folio, contacto: s.contacto, cliente: s.cliente });
});
const hits = {};
const limite = (req, res, next) => {   // máximo 40 consultas por minuto por IP en las páginas públicas de firma
  const m = Math.floor(Date.now() / 60e3), h = hits[req.ip] && hits[req.ip].m === m ? hits[req.ip] : (hits[req.ip] = { m, n: 0 });
  if (++h.n > 40) return bad(res, 429, 'Demasiados intentos, espera un minuto'); next();
};
const porToken = tk => tk && tk.length >= 32 ? db.servicios.find(s => s.firmaToken === tk && s.estatus === 'Pendiente de firma') : null;
app.get('/api/firma/:token', limite, (req, res) => {
  const s = porToken(req.params.token), C = conf(), F = s ? fmtDe(s) : null;
  if (!s) return bad(res, 404, 'Este link ya no es válido o la orden ya fue firmada.');
  if (Date.now() > s.firmaExp) return bad(res, 410, 'Este link venció. Pide al técnico que te envíe uno nuevo.');
  ok(res, { nombre: C.nombre, empresa: C.empresa, color: C.color, tieneLogo: F.logo && (C.logo || fs.existsSync(LOGO)),
    orden: { folio: s.folio, cliente: s.cliente, lugar: s.lugar, ciudad: s.ciudad, fecha: s.fecha, hora: s.hora, motivo: s.motivo, tecnico: s.tecnico, recibe: s.recibe, comentario: s.comentario,
      campos: F.campos.filter(c => c.on && s[c.k]).map(c => ({ label: c.label, valor: s[c.k] })), formato: F.nombre, elec: s.elec || null, obsElec: s.obsElec || '', nombreCliente: s.nombreCliente || s.recibe || '' } });
});
app.post('/api/firma/:token', limite, async (req, res) => {
  const s = porToken(req.params.token);
  if (!s) return bad(res, 404, 'Este link ya no es válido o la orden ya fue firmada.');
  if (Date.now() > s.firmaExp) return bad(res, 410, 'Este link venció. Pide al técnico que te envíe uno nuevo.');
  const firma = dataImg(req.body.firma), nombre = t(req.body.nombre).slice(0, 80);
  if (!firma || firma.length < 500) return bad(res, 400, 'Dibuja tu firma en el recuadro');
  if (!nombre) return bad(res, 400, 'Escribe tu nombre');
  if (s.firmando) return bad(res, 409, 'La firma ya se está procesando');
  s.firmando = true;
  const respaldo = { firmaInfo: s.firmaInfo, urlDoc: s.urlDoc };
  try {
    const files = {};
    for (const m of (s.fotosMeta || [])) { const buf = await blobGet(m.nombre); if (buf) (files[m.campo] = files[m.campo] || []).push({ buffer: buf }); }
    const ft = s.firmaTecBlob ? await blobGet(s.firmaTecBlob) : null;
    s.firmaInfo = { ts: Date.now(), ip: req.ip };
    await cierraConPdf(s, files, { firmaCliente: req.body.firma, nombreCliente: nombre, firmaTecnico: ft ? 'data:image/png;base64,' + ft.toString('base64') : '' });
    s.nombreCliente = nombre; s.firmaToken = null; s.firmaExp = 0;
    await borraArchivos({ fotosMeta: s.fotosMeta, firmaTecBlob: s.firmaTecBlob }); s.fotosMeta = []; s.firmaTecBlob = '';
    s.firmando = false; save(); ok(res, { descargaUrl: s.urlDoc, chkUrl: s.urlChk || '' });
  } catch (e) {
    console.error(e); s.firmando = false; s.firmaInfo = respaldo.firmaInfo; s.urlDoc = respaldo.urlDoc; s.estatus = 'Pendiente de firma';
    bad(res, 500, 'No se pudo guardar la firma, inténtalo de nuevo');
  }
});

// ---------- Modo demostración (DEMO=1): usuarios y órdenes de ejemplo, solo la primera vez ----------
async function sembrarDemo() {
  if (process.env.DEMO !== '1' || db.demoListo) return;
  const hoy = Date.now() - 6 * 3600e3, DIA = 864e5;
  const dmy = off => new Date(hoy + off * DIA).toISOString().slice(0, 10).split('-').reverse().join('/');
  const pass = bcrypt.hashSync(process.env.DEMO_PASS || 'demo1234', 10);
  [['tecnico.demo', 'Luis Hernández', 'tec', '5512345601'], ['soporte.demo', 'Ana Ramírez', 'soporte', '5512345602'], ['cliente.demo', 'Transportes del Norte', 'cliente', '5512345603']]
    .forEach(([usuario, nombre, r, telefono]) => {
      if (db.usuarios.some(u => u.usuario === usuario)) return;
      const u = { usuario, nombre, rol: r, activo: true, hash: pass, telefono };
      if (r === 'soporte') u.turno = { inicio: '07:00', fin: '15:00' };
      if (r === 'cliente') u.cliente = 'Transportes del Norte';
      db.usuarios.push(u);
    });
  const TEC = 'Luis Hernández', C1 = 'Transportes del Norte', C2 = 'Logística Express';
  const base = (folio, off, hora, motivo, cl, extra) => nuevoServicio({ folio, tecnico: TEC, fecha: dmy(off), hora, motivo, cliente: cl, razon: cl + ' S.A. de C.V.',
    lugar: 'Patio principal', recibe: 'Jorge Martínez', contacto: '5598765432', ciudad: 'Monterrey', edo: 'Nuevo León', ...extra });
  const ts = (off, hh) => new Date(hoy + off * DIA).setUTCHours(hh + 6, 0, 0, 0);
  const elec = {}; ELEC.forEach(it => { elec[it] = 'Sí'; });
  const eq = (n, p) => ({ serie: 'G9' + n + '0045A', imei: '86400000000' + n + '000', sim: '8952140000000' + n + '00', economico: 'ECO-' + p, placas: 'DEM-' + p + '1', vin: '1FTFW1ET5DFC10312', vMarca: 'Ford', vModelo: 'F-150', vAnio: 2013, vTipo: 'Pickup' });
  const hechas = [
    base('DEMO-001', -5, '09:00', 'Instalación', C1, { ...eq(1, '101'), arnes: 'Arnés en Y para OBD', comentario: 'Instalación sin novedades. Equipo reportando en plataforma.', elec, obsElec: 'Sin observaciones', abiertoEn: ts(-5, 9), terminadoEn: ts(-5, 9) + 55 * 60e3 }),
    base('DEMO-002', -2, '11:00', 'Revisión', C1, { ...eq(2, '102'), arnes: 'Arnés en Y para OBD', comentario: 'Se revisó cableado y se reubicó el equipo.', abiertoEn: ts(-2, 11), terminadoEn: ts(-2, 11) + 40 * 60e3 }),
    base('DEMO-008', -1, '10:00', 'Instalación', C2, { ...eq(3, '201'), arnes: 'Arnés en Y para OBD', comentario: 'Instalación completada.', abiertoEn: ts(-1, 10), terminadoEn: ts(-1, 10) + 70 * 60e3 })
  ];
  for (const s of hechas) { await cierraConPdf(s, {}, { nombreCliente: 'Jorge Martínez' }); s.completadoEn = s.terminadoEn; db.servicios.push(s); }
  db.servicios.push(
    base('DEMO-003', 1, '09:30', 'Instalación', C1, {}),
    base('DEMO-004', 0, '15:00', 'Revisión', C2, { lugar: 'Sucursal Centro' }),
    base('DEMO-005', 0, '10:00', 'Instalación', C1, { estatus: 'En curso', abiertoEn: ts(0, 10) }),
    base('DEMO-006', 3, '12:00', 'Instalación', C2, { camara: 'Sí', accesorios: 'Cámara interior' }),
    base('DEMO-007', -1, '16:00', 'Instalación', C1, { ...eq(4, '103'), comentario: 'Cliente no estaba presente al terminar.', nombreCliente: 'Jorge Martínez', terminadoEn: ts(-1, 16) + 50 * 60e3, abiertoEn: ts(-1, 16), estatus: 'Pendiente de firma', firmaToken: crypto.randomBytes(24).toString('hex'), firmaExp: Date.now() + 7 * DIA }));
  db.validaciones.push({ id: crypto.randomBytes(5).toString('hex'), folio: 'DEMO-001', tecnico: TEC, cliente: C1, motivo: 'Instalación', nota: 'Favor de validar que el equipo reporta posición.', estado: 'Pendiente', creadoEn: Date.now() - 3600e3 });
  db.demoListo = true; save();
}

cargar().then(async () => {
  sembrar(); await sembrarDemo();
  app.listen(PORT, () => console.log(conf().nombre + ' en puerto ' + PORT + (USE_PG ? ' (datos en base de datos externa)' : ' (datos en archivo local)') + (geotabCfg() ? ' · Geotab configurado' : '')));
}).catch(e => { console.error('No se pudo iniciar:', e.message); process.exit(1); });
