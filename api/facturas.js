// (4.0) Facturas del bot: borradores de Gigstack → aprobar y timbrar desde Growth.
// La llave de Gigstack y el token de Kapso viven solo aquí (variables de entorno en Vercel). El navegador solo habla con /api/facturas.
// Todas las operaciones piden el PIN de Facturación (FACTURAS_PIN); con varios intentos fallidos desde la misma IP se bloquea 15 min.
const crypto = require("crypto");
const { requireAuth, send, body } = require("../lib/auth");
const { cmd } = require("../lib/kv");

const GIG = "https://api.gigstack.io/v2";
const KAPSO_FN = "https://api.kapso.ai/platform/v1/functions/e34e1f71-28d2-473b-a6ba-3da4c998fdce/invoke";
const ORIGENES = new Set(["bot-soporte-factura", "whatsapp"]);
const LOG = "fgig:log", ERR = "fgig:err"; // hashes propios (no se leen desde /api/db)

function err(status, code, message) { const e = new Error(message || code); e.status = status; e.code = code; return e; }

async function gig(method, path, payload) {
  const key = process.env.GIGSTACK_API_KEY;
  if (!key) throw err(503, "falta_llave", "Falta GIGSTACK_API_KEY en Vercel");
  const r = await fetch(GIG + path, { method, headers:{ Authorization:"Bearer " + key, "Content-Type":"application/json" }, body:payload === undefined ? undefined : JSON.stringify(payload) });
  const ct = String(r.headers && r.headers.get ? r.headers.get("content-type") || "" : "");
  if (/application\/pdf|octet-stream/i.test(ct)) { const buf = Buffer.from(await r.arrayBuffer()); return { status:r.status, ok:r.ok, j:{ data:{ pdf:buf.toString("base64") } } }; }
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) { j = { message:t.slice(0, 300) }; }
  return { status:r.status, ok:r.ok, j:j || {} };
}
// mensaje legible de un error de Gigstack (incluye los errores del SAT/PAC que vienen anidados en message)
function gigError(res) {
  const j = res.j || {}, m = j.message;
  if (m && typeof m === "object") return [m.providerMessage, m.error, m.code].filter(Boolean).join(" · ") || JSON.stringify(m).slice(0, 300);
  return [typeof m === "string" ? m : "", j.error && typeof j.error === "string" ? j.error : (j.error && j.error.message) || ""].filter(Boolean).join(" · ") || `Gigstack respondió ${res.status}`;
}

// el navegador no guarda el PIN: con el PIN correcto recibe un pase firmado (12 h); si cambian FACTURAS_PIN en Vercel, los pases viejos dejan de servir
const firma = data => crypto.createHmac("sha256", "fgig:" + String(process.env.FACTURAS_PIN || "") + ":" + String(process.env.SESSION_SECRET || "")).update(data).digest("base64url");
function pase() { const exp = String(Date.now() + 12 * 3600e3); return exp + "." + firma(exp); }
function paseOk(t) { const [exp, sig] = String(t || "").split("."); if (!exp || !sig || Number(exp) < Date.now()) return false; const good = firma(exp);
  return good.length === sig.length && crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig)); }
async function checkPin(req, pin, tok) {
  const ok = process.env.FACTURAS_PIN;
  if (!ok) throw err(503, "falta_pin", "Falta FACTURAS_PIN en Vercel");
  if (tok && paseOk(tok)) return;
  if (tok && !pin) throw err(401, "pase", "Tu acceso a Facturación venció: escribe el PIN otra vez");
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const k = "fgig:pinfail:" + crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
  let fails = 0; try { fails = Number(await cmd("GET", k)) || 0; } catch (_) {}
  if (fails >= 8) throw err(429, "bloqueado", "Demasiados intentos con PIN incorrecto. Espera 15 minutos.");
  const a = Buffer.from(String(pin || "")), b = Buffer.from(String(ok));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    try { await cmd("SET", k, String(fails + 1), "PX", String(15 * 60 * 1000)); } catch (_) {}
    throw err(401, "pin", "PIN incorrecto");
  }
}

const meta = d => (d && d.metadata && typeof d.metadata === "object") ? d.metadata : {};
const esBot = d => ORIGENES.has(String(meta(d).origen || ""));
const telDe = d => String(meta(d).telefono || meta(d.client || {}).telefono || (d.client && d.client.phone) || "").trim();
const ms = v => { const n = Number(v); return n ? (n < 1e12 ? n * 1000 : n) : (v ? Date.parse(v) || 0 : 0); };
function slim(d) {
  const c = d.client || {}, m = meta(d);
  return { id:d.id, creado:ms(d.created_at), nombre:c.legal_name || c.name || "", rfc:c.tax_id || "", correo:c.email || "", cuenta:m.cuenta || "", total:Number(d.total) || 0,
    forma:d.payment_form || "", conversacion:m.conversacion || "", telefono:telDe(d), folio_bot:m.folio || "", fecha_pago:m.fecha_pago || "", origen:m.origen || "",
    livemode:d.livemode !== false, serie:d.series || "", status:d.status || (d.draft ? "draft" : ""), meta:m };
}
async function hget(h, id) { try { const v = await cmd("HGET", h, id); return v ? JSON.parse(v) : null; } catch (_) { return null; } }
async function hset(h, id, obj) { await cmd("HSET", h, id, JSON.stringify(obj)); }
async function hall(h) { const flat = await cmd("HGETALL", h) || []; const o = {}; for (let i = 0; i < flat.length; i += 2) { try { o[flat[i]] = JSON.parse(flat[i + 1]); } catch (_) {} } return o; }

async function leerBorrador(id) {
  const r = await gig("GET", "/invoices/draft/" + encodeURIComponent(id));
  if (r.status === 404) return null;
  if (!r.ok) throw err(502, "gigstack", gigError(r));
  return r.j.data || null;
}
async function avisoKapso(cuerpo) {
  const tok = process.env.GROWTH_TOKEN;
  if (!tok) return { ok:false, error:"Falta GROWTH_TOKEN en Vercel" };
  try {
    const r = await fetch(KAPSO_FN, { method:"POST", headers:{ "Content-Type":"application/json", "x-growth-token":tok }, body:JSON.stringify(cuerpo) });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (_) { j = { raw:t.slice(0, 200) }; }
    const res = j && typeof j === "object" ? (j.ok !== undefined ? j : (j.data && j.data.ok !== undefined ? j.data : (j.result && j.result.ok !== undefined ? j.result : j))) : {};
    if (r.ok && res.ok === true) return { ok:true, ejecucion:res.ejecucion || "" };
    return { ok:false, error:String(res.error || res.message || j.message || `Kapso respondió ${r.status}`).slice(0, 300) };
  } catch (e) { return { ok:false, error:String(e.message || e).slice(0, 300) }; }
}
function cuerpoAviso(evento, x, extra) {
  const c = { evento, telefono:x.telefono, monto:x.total, correo:x.correo, nombre:x.nombre, quien:x.quien, ...extra };
  if (x.cuenta) c.cuenta = x.cuenta;
  if (!x.livemode) c.prueba = true; // llave de pruebas de Gigstack → Kapso solo le escribe a los números del equipo
  return c;
}
const slimInv = f => { const c = f.client || {}, m = meta(f); return { uuid:f.uuid || "", serie:f.series || "", folio:f.folio_number ?? "", total:Number(f.total) || 0, fecha:ms(f.created_at || f.date),
  status:f.status || "", correo:String(c.email || "").toLowerCase(), rfc:String(c.tax_id || c.rfc || "").toUpperCase(), nombre:c.legal_name || c.name || "", fecha_pago:m.fecha_pago || "", cuenta:String(m.cuenta || "").toLowerCase(), origen:m.origen || "", folio_bot:m.folio || "" }; };
const cacheBus = global.__fgigBus || (global.__fgigBus = new Map());
async function buscarEmitidas(correo, rfc, dias) {
  correo = String(correo || "").toLowerCase().trim(); rfc = String(rfc || "").toUpperCase().trim();
  const key = correo + "|" + rfc + "|" + dias, hit = cacheBus.get(key);
  if (hit && Date.now() - hit.at < 90000) return hit.v;
  const desde = Date.now() - (dias || 60) * 864e5, out = new Map();
  const tira = async (q, fields) => {
    const r = await gig("GET", `/invoices/search?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&limit=100`);
    if (!r.ok) throw err(502, "gigstack", gigError(r));
    (Array.isArray(r.j.data) ? r.j.data : []).forEach(f => { const x = slimInv(f); if (x.uuid && x.status === "valid" && x.fecha >= desde) out.set(x.uuid, x); });
  };
  if (/@/.test(correo)) await tira(correo, "client.email");
  if (rfc.length >= 12) await tira(rfc, "client.rfc");
  const v = [...out.values()].filter(x => (!/@/.test(correo) || !x.correo || x.correo === correo || (rfc && x.rfc === rfc)) && (!rfc || !x.rfc || x.rfc === rfc || x.correo === correo)).sort((a, b) => b.fecha - a.fecha);
  cacheBus.set(key, { at:Date.now(), v }); return v;
}
const mismoMonto = (a, b) => Math.abs(Number(a) - Number(b)) < 1;
// (4.1, Rodrigo) bloquea si ya hay una emitida del mismo pago (metadata.fecha_pago). Sin fecha_pago: aviso si hay una del mismo correo y total en 25 días.
// En los dos casos solo se sigue con motivo (queda guardado quién y por qué)
const normF = v => String(v || "").toLowerCase().replace(/\s+/g, " ").trim();
// (31 dic, Rodrigo) factura emitida a mano: sin fecha_pago, mismo RFC o correo y mismo total, hecha después del borrador (o hasta 2 días antes) → bloqueo
function aManoDe(x, emitidas) {
  const rfc = String(x.rfc || "").toUpperCase(), correo = String(x.correo || "").toLowerCase(), desde = (x.creado || Date.now()) - 2 * 864e5;
  return emitidas.find(y => !y.fecha_pago && mismoMonto(y.total, x.total) && ((rfc && y.rfc === rfc) || (correo && y.correo === correo)) && y.fecha >= desde) || null;
}
function duplicadoDe(x, emitidas) {
  if (x.fecha_pago) { const f = emitidas.find(y => y.fecha_pago && normF(y.fecha_pago) === normF(x.fecha_pago) && true); if (f) return { tipo:"bloqueo", f };
    const m = aManoDe(x, emitidas); return m ? { tipo:"bloqueo", f:m, amano:true } : null; }
  const f = emitidas.find(y => mismoMonto(y.total, x.total) && y.correo && y.correo === String(x.correo || "").toLowerCase() && y.fecha >= Date.now() - 25 * 864e5);
  return f ? { tipo:"aviso", f } : null;
}
const limpiaTxt = (s, n) => String(s || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

module.exports = requireAuth(async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { error:"method" });
  const b = await body(req);
  await checkPin(req, b.pin, b.tok);
  const op = String(b.op || "");

  if (op === "check") {
    // modo de la llave (livemode de Gigstack): pruebas → aviso a Kapso con prueba:true y sin correo a clientes; producción → normal
    let modo = "";
    if (process.env.GIGSTACK_API_KEY) {
      for (const path of ["/invoices/draft?limit=1", "/invoices/income?limit=1"]) {
        try { const r = await gig("GET", path); const d = r.ok && Array.isArray(r.j.data) && r.j.data[0]; if (d && typeof d.livemode === "boolean") { modo = d.livemode ? "produccion" : "pruebas"; break; } } catch (_) {}
      }
    }
    return send(res, 200, { ok:true, tok:pase(), llave:!!process.env.GIGSTACK_API_KEY, token:!!process.env.GROWTH_TOKEN, modo });
  }

  if (op === "list") {
    const out = []; let next = null;
    for (let i = 0; i < 15; i++) {
      const r = await gig("GET", `/invoices/draft?limit=100&order_by=timestamp&sort=desc${next ? "&next=" + encodeURIComponent(next) : ""}`);
      if (!r.ok) throw err(502, "gigstack", gigError(r));
      (Array.isArray(r.j.data) ? r.j.data : []).forEach(d => { if (esBot(d) && (d.status || "draft") === "draft") out.push(slim(d)); });
      next = r.j.next || null; if (!next) break;
    }
    const errs = await hall(ERR), log = await hall(LOG);
    const rows = out.filter(x => !(log[x.id] && log[x.id].estado === "emitida")).map(x => ({ ...x, error:errs[x.id] || null, avisoPend:log[x.id] && log[x.id].estado === "aviso_pendiente" ? log[x.id] : null }));
    return send(res, 200, { ok:true, rows });
  }

  if (op === "preview") {
    const id = limpiaTxt(b.id, 80); if (!id) return send(res, 400, { error:"id" });
    const r = await gig("POST", "/invoices/draft/" + encodeURIComponent(id) + "/preview");
    if (!r.ok) return send(res, 200, { ok:false, error:"Gigstack: " + gigError(r) });
    const dd = r.j.data || r.j || {};
    let pdf = dd.pdf || dd.preview_pdf || dd.file || "", url = dd.url || dd.pdf_url || dd.preview_url || "";
    if (!pdf && !url) { const d = await leerBorrador(id).catch(() => null); pdf = (d && d.preview_pdf) || ""; }
    if (!pdf && !url) return send(res, 200, { ok:false, error:"Gigstack respondió sin PDF (campos: " + Object.keys(dd).join(", ").slice(0, 120) + ")" });
    return send(res, 200, { ok:true, pdf:String(pdf).replace(/^data:application\/pdf;base64,/, ""), url });
  }

  if (op === "stamp" || op === "reject" || op === "amano") {
    const id = limpiaTxt(b.id, 80), quien = limpiaTxt(b.quien, 40), motivo = limpiaTxt(b.motivo, 300), uuidMano = limpiaTxt(b.uuid, 60).toUpperCase();
    if (!id || !quien) return send(res, 400, { error:"Falta quién aprueba" });
    if (op === "reject" && !motivo) return send(res, 400, { error:"Falta el motivo" });
    if (op === "amano" && !uuidMano) return send(res, 400, { error:"Falta la factura emitida" });
    // un solo timbrado por borrador: candado en Redis mientras se procesa
    const lock = "fgig:lock:" + id;
    const got = await cmd("SET", lock, quien, "NX", "PX", "120000");
    if (!got) return send(res, 200, { ok:false, ocupado:true, error:"Alguien ya la está procesando. Espera unos segundos." });
    try {
      const d = await leerBorrador(id);
      if (!d || (d.status && d.status !== "draft")) return send(res, 200, { ok:false, yaNo:true, error:"Este borrador ya no está pendiente en Gigstack (alguien lo timbró o lo borró)." });
      if (!esBot(d)) return send(res, 403, { error:"No es un borrador del bot" });
      const x = { ...slim(d), quien };
      const ahora = new Date().toISOString();
      if (op === "stamp") {
        // regla de duplicados: misma factura (correo y RFC) en los últimos 60 días con el mismo total o del mismo pago → solo con motivo
        const forzar = limpiaTxt(b.forzar, 300);
        const dd = duplicadoDe(x, await buscarEmitidas(x.correo, x.rfc, 60)), dup = dd && dd.f;
        if (dup && !forzar) return send(res, 200, { ok:false, duplicado:dup, dupTipo:dd.tipo, error:`Ya existe la factura ${dup.serie}${dup.folio} por $${dup.total}` });
        // con la llave de pruebas no se manda correo a clientes reales: solo a correos @chambas.ai
        const sendEmail = x.livemode || /@chambas\.ai$/i.test(x.correo);
        const r = await gig("POST", "/invoices/draft/" + encodeURIComponent(id) + "/stamp", { send_email:sendEmail });
        if (!r.ok) { const e = gigError(r); await hset(ERR, id, { error:e, at:ahora, quien }); return send(res, 200, { ok:false, error:e }); }
        const inv = r.j.data || {};
        const reg = { estado:"emitida", id, uuid:inv.uuid || "", serie:inv.series || x.serie, folio:inv.folio_number ?? "", nombre:x.nombre, rfc:x.rfc, correo:x.correo, cuenta:x.cuenta,
          total:Number(inv.total) || x.total, telefono:x.telefono, conversacion:x.conversacion, livemode:x.livemode, aprobado_por:quien, aprobado_en:ahora, correo_enviado:sendEmail,
          ...(dup ? { duplicado_forzado:{ tipo:dd.tipo, factura:`${dup.serie}${dup.folio}`, uuid:dup.uuid, motivo:forzar, quien, at:ahora } } : {}) };
        await hset(LOG, id, reg); try { await cmd("HDEL", ERR, id); } catch (_) {}
        reg.aviso = await avisoKapso(cuerpoAviso("emitida", { ...reg, quien }, { uuid:reg.uuid }));
        await hset(LOG, id, reg);
        return send(res, 200, { ok:true, reg });
      }
      if (op === "amano") {
        // (31 dic) Ya se emitió a mano: se confirma en Gigstack que la factura existe (mismo cliente y monto) y se borra el borrador. Sin aviso al cliente (ya tiene su factura).
        const f = (await buscarEmitidas(x.correo, x.rfc, 60)).find(y => y.uuid.toUpperCase() === uuidMano);
        if (!f || !mismoMonto(f.total, x.total)) return send(res, 200, { ok:false, error:"No encontré esa factura en Gigstack con el mismo cliente y monto. No se borró el borrador." });
        const del = await gig("DELETE", "/invoices/draft/" + encodeURIComponent(id));
        if (!del.ok && del.status !== 404) return send(res, 200, { ok:false, error:"No se pudo borrar el borrador en Gigstack: " + gigError(del) });
        const reg = { estado:"emitida", a_mano:true, id, uuid:f.uuid, serie:f.serie, folio:f.folio, nombre:x.nombre, rfc:x.rfc, correo:x.correo, cuenta:x.cuenta, total:f.total, telefono:x.telefono,
          conversacion:x.conversacion, livemode:x.livemode, aprobado_por:quien, aprobado_en:ahora, correo_enviado:false, nota:"emitida a mano en Gigstack; se borró el borrador del bot" };
        await hset(LOG, id, reg); try { await cmd("HDEL", ERR, id); } catch (_) {}
        return send(res, 200, { ok:true, reg });
      }
      // No emitir: primero el aviso a Kapso (todavía puede leer el borrador); si falla, no se borra y se puede reintentar
      const aviso = await avisoKapso(cuerpoAviso("no_emitida", x, { borrador_id:id, motivo }));
      if (!aviso.ok) return send(res, 200, { ok:false, avisoFallo:true, error:"No se pudo avisar a Kapso: " + aviso.error + " · el borrador NO se borró; intenta de nuevo." });
      const del = await gig("DELETE", "/invoices/draft/" + encodeURIComponent(id));
      if (!del.ok && del.status !== 404) return send(res, 200, { ok:false, error:"Kapso ya avisó al cliente, pero no se pudo borrar el borrador en Gigstack: " + gigError(del) });
      const reg = { estado:"no_emitida", id, nombre:x.nombre, rfc:x.rfc, correo:x.correo, cuenta:x.cuenta, total:x.total, telefono:x.telefono, conversacion:x.conversacion, livemode:x.livemode,
        rechazado_por:quien, rechazado_en:ahora, motivo_no_emitir:motivo, aviso };
      await hset(LOG, id, reg); try { await cmd("HDEL", ERR, id); } catch (_) {}
      return send(res, 200, { ok:true, reg });
    } finally { try { await cmd("DEL", lock); } catch (_) { try { await cmd("SET", lock, "x", "PX", "1"); } catch (__) {} } }
  }

  if (op === "buscar") { // facturas emitidas en Gigstack por correo/RFC (para duplicados, “Marcar emitida” y el cierre automático)
    const items = Array.isArray(b.items) ? b.items.slice(0, 25) : [];
    const out = {};
    for (const it of items) { const k = limpiaTxt(it.k, 120); if (!k) continue;
      try { out[k] = await buscarEmitidas(limpiaTxt(it.correo, 120), limpiaTxt(it.rfc, 20), Math.min(Math.max(Number(it.dias) || 60, 1), 400)); } catch (e) { out[k] = { error:String(e.message || e).slice(0, 200) }; } }
    return send(res, 200, { ok:true, res:out });
  }
  if (op === "correosRfc") { // (29 dic) correos de Gigstack con el mismo RFC, para encontrar pagos hechos desde otro correo del mismo cliente
    const items = Array.isArray(b.items) ? b.items.slice(0, 25) : [];
    const out = {};
    for (const it of items) { const rfc = limpiaTxt(it.rfc, 20).toUpperCase(); if (!/^[A-Z&Ñ]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc) || rfc === "XAXX010101000") continue;
      try {
        const r = await gig("GET", "/clients/search?q=" + encodeURIComponent(rfc));
        if (!r.ok) { out[rfc] = { error:gigError(r) }; continue; }
        const mails = new Set();
        for (const c of (r.j && r.j.data) || []) { if (String(c.tax_id || "").toUpperCase() === rfc && /@/.test(c.email || "")) mails.add(String(c.email).toLowerCase().trim()); }
        out[rfc] = [...mails];
      } catch (e) { out[rfc] = { error:String(e.message || e).slice(0, 200) }; } }
    return send(res, 200, { ok:true, res:out });
  }
  if (op === "aviso") { // reintentar el aviso a Kapso de una factura ya timbrada (la factura no se toca)
    const id = limpiaTxt(b.id, 80); const reg = await hget(LOG, id);
    if (!reg || reg.estado !== "emitida") return send(res, 400, { error:"No hay factura timbrada con ese id" });
    reg.aviso = await avisoKapso(cuerpoAviso("emitida", { ...reg, quien:reg.aprobado_por }, { uuid:reg.uuid }));
    await hset(LOG, id, reg);
    return send(res, 200, { ok:reg.aviso.ok, reg, error:reg.aviso.error });
  }

  if (op === "log") { // Emitidas y No emitidas del mes en curso (hora de México)
    const mes = new Intl.DateTimeFormat("en-CA", { timeZone:"America/Mexico_City", year:"numeric", month:"2-digit" }).format(new Date()).slice(0, 7);
    const log = Object.values(await hall(LOG)).filter(r => mesMx(r.aprobado_en || r.rechazado_en) === mes);
    // también las que se timbraron directo en Gigstack (sin pasar por Growth)
    let fuera = [];
    if (process.env.GIGSTACK_API_KEY) {
      const ya = new Set(log.map(r => r.uuid).filter(Boolean));
      for (const org of ORIGENES) {
        const r = await gig("GET", `/invoices/income?limit=100&status=valid&metadata.origen=${encodeURIComponent(org)}&created[gte]=${mes}-01`);
        if (!r.ok) continue;
        (Array.isArray(r.j.data) ? r.j.data : []).forEach(f => { if (!f.uuid || ya.has(f.uuid) || mesMx(new Date(ms(f.created_at)).toISOString()) !== mes) return; const c = f.client || {}, m = meta(f);
          fuera.push({ estado:"emitida", uuid:f.uuid, serie:f.series || "", folio:f.folio_number ?? "", nombre:c.legal_name || c.name || "", rfc:c.tax_id || "", correo:c.email || "", cuenta:m.cuenta || "",
            total:Number(f.total) || 0, aprobado_por:m.aprobado_por || "", aprobado_en:new Date(ms(f.created_at)).toISOString(), fueraDeGrowth:!m.aprobado_por }); ya.add(f.uuid); });
      }
    }
    return send(res, 200, { ok:true, mes, rows:[...log, ...fuera] });
  }
  send(res, 400, { error:"op" });
});
function mesMx(iso) { if (!iso) return ""; try { return new Intl.DateTimeFormat("en-CA", { timeZone:"America/Mexico_City", year:"numeric", month:"2-digit" }).format(new Date(iso)).slice(0, 7); } catch (_) { return ""; } }
