// Lectura de la flota desde la API de Geotab (JSON-RPC). Sin dependencias: usa fetch de Node 18+.
// Variables de entorno: GEOTAB_DATABASE, GEOTAB_USER, GEOTAB_PASSWORD y, si hace falta, GEOTAB_SERVER (por defecto my.geotab.com).
const { categoria } = require('./lib');

async function rpc(host, method, params, f) {
  const r = await f(`https://${host}/apiv1`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, params }) });
  if (!r.ok) throw new Error('Geotab respondió HTTP ' + r.status);
  const d = await r.json();
  if (d.error) throw new Error((d.error.errors && d.error.errors[0] && d.error.errors[0].message) || d.error.message || 'Error de Geotab');
  return d.result;
}

// Solo comprueba que la base, el usuario y la contraseña funcionen
async function probar(cfg, f = fetch) {
  const auth = await rpc(cfg.server || 'my.geotab.com', 'Authenticate', { database: cfg.database, userName: cfg.user, password: cfg.password }, f);
  return { ok: true, servidor: auth.path && auth.path !== 'ThisServer' ? auth.path : (cfg.server || 'my.geotab.com') };
}

// Cámaras (GO Focus / Surfsight, GO Focus Plus y otras nativas de Geotab): viven en el servicio de video de Geotab,
// no en MyGeotab. Se consultan con la misma sesión. Devuelve [] y el error si el servicio no responde.
const PARTNER = { surfsight: 'GO Focus', gofocus: 'GO Focus Plus', smarterai: 'GO Focus Plus', sensata: 'Sensata', lytx: 'Lytx', netradyne: 'Netradyne' };
async function leerCamaras(host, credentials, f, now) {
  const h = { 'X-MyGeotab-Database': encodeURIComponent(credentials.database), 'X-MyGeotab-Username': credentials.userName, 'X-MyGeotab-SessionId': credentials.sessionId, 'X-MyGeotab-Path': host, Accept: 'application/json' };
  let ultimoError = '';
  for (const url of ['https://media-services.geotab.com/api/DeviceMappings', 'https://media-services.geotab.com/DeviceMappings']) {
    try {
      const r = await f(url, { headers: h });
      if (!r.ok) { ultimoError = 'servicio de cámaras HTTP ' + r.status; continue; }
      const d = await r.json(), l = Array.isArray(d) ? d : d.data || d.items || d.result || d.deviceMappings || [];
      return { camaras: l.map(c => { const t = c.partnerDeviceLastOnlineAt ? Date.parse(c.partnerDeviceLastOnlineAt) : null;
        return { goSerie: c.associatedDeviceSerialNumber || '', camara: c.partnerDeviceId || '', marca: PARTNER[String(c.partnerId || '').toLowerCase()] || c.partnerId || '',
          estado: { online: 'En línea', offline: 'Fuera de línea', standby: 'En espera' }[String(c.deviceStatus || '').toLowerCase()] || 'Desconocido',
          ultima: t ? new Date(t).toISOString() : null, dias: t ? Math.max(0, Math.floor((now - t) / 864e5)) : null, activa: c.isOnboarded !== false }; }), error: '' };
    } catch (e) { ultimoError = e.message; }
  }
  return { camaras: [], error: ultimoError || 'sin respuesta' };
}

async function leerFlota(cfg, f = fetch, now = Date.now()) {
  const host0 = cfg.server || 'my.geotab.com';
  const auth = await rpc(host0, 'Authenticate', { database: cfg.database, userName: cfg.user, password: cfg.password }, f);
  const host = auth.path && auth.path !== 'ThisServer' ? auth.path : host0, credentials = auth.credentials;
  const [devices, estados, cam] = await Promise.all([
    rpc(host, 'Get', { typeName: 'Device', credentials }, f),
    rpc(host, 'Get', { typeName: 'DeviceStatusInfo', credentials }, f),
    leerCamaras(host, credentials, f, now)]);
  const ultima = {}; estados.forEach(e => { if (e.device && e.device.id && e.dateTime) ultima[e.device.id] = Date.parse(e.dateTime); });
  const porSerie = {}; devices.forEach(d => { porSerie[d.serialNumber] = d; });
  const unidades = devices.filter(d => !d.activeTo || Date.parse(d.activeTo) > now).map(d => {
    const t = ultima[d.id], dias = t ? Math.max(0, Math.floor((now - t) / 864e5)) : null;
    return { id: d.id, nombre: d.name || '', serie: d.serialNumber || '', vin: d.vehicleIdentificationNumber || '', placas: d.licensePlate || '',
      ultima: t ? new Date(t).toISOString() : null, dias, categoria: categoria(dias) };
  }).sort((a, b) => (b.dias ?? 1e9) - (a.dias ?? 1e9));
  const camaras = cam.camaras.filter(c => c.activa).map(c => { const d = porSerie[c.goSerie] || {}; return { ...c, nombre: d.name || '', placas: d.licensePlate || '' }; })
    .sort((a, b) => (b.dias ?? 1e9) - (a.dias ?? 1e9));
  return { unidades, camaras, errorCamaras: cam.error };
}

module.exports = { leerFlota, probar };
