// Puerta única para los datos: mismo nombre de servidor y herramienta que usaba el CRM en claude.ai.
const { requireAuth, send, body } = require("../lib/auth");
const { callTool } = require("../lib/mcpclient");
const { exportXlsx } = require("../lib/google");
const { searchChannel, postTodo } = require("../lib/slack");
const { Pool, types } = require("pg");
[1082, 1114, 1184].forEach(oid => types.setTypeParser(oid, v => v)); // fechas como texto, igual que antes
let pool = global.__pgPool;
const getPool = () => pool || (pool = global.__pgPool = new Pool({ connectionString:process.env.DATABASE_URL, ssl:process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized:false }, max:3 }));
const memo = global.__crmMemo || (global.__crmMemo = new Map());
async function cached(key, ms, fn) {
  const h = memo.get(key); if (h && Date.now() - h.at < ms) return h.v;
  const v = await fn(); memo.set(key, { at:Date.now(), v });
  if (memo.size > 200) memo.delete(memo.keys().next().value);
  return v;
}
const KAPSO_TOOLS = new Set(["list_whatsapp_conversations", "kapso_inbox_read", "list_whatsapp_messages", "list_whatsapp_templates", "list_whatsapp_broadcasts", "list_whatsapp_broadcast_recipients"]); // solo lectura
// Única excepción a las tablas de candidatos (decisión de Marina, 8 dic): nombre y teléfono SOLO de los candidatos que dijeron
// "me contrataron" en los últimos 60 días, en vacantes activas y que el cliente todavía no confirma. Consulta fija: no recibe SQL de afuera.
const SQL_CONTRATADOS_FECHAS = `SELECT encode(sha256(RIGHT(regexp_replace(COALESCE(NULLIF(e.phone,''), l.phone),'\\D','','g'),10)::bytea),'hex') h, COALESCE(u."adminId", u.id)::text acc, v.name panel, COALESCE(vs.title, v.name) titulo, v.status, COALESCE(NULLIF(TRIM(u.name),''), u.email) reclutador, u.email reclutador_mail, COALESCE(adm.email, u.email) cuenta_mail, to_char(MAX(c.answered_at) AT TIME ZONE 'America/Mexico_City','YYYY-MM-DD HH24:MI') marco
FROM interview i JOIN vacancy v ON v.id = i."vacancyId" JOIN "user" u ON u.id = v."userId" LEFT JOIN "user" adm ON adm.id = u."adminId" LEFT JOIN vacancy_structured vs ON vs.vacancy_id::text = v.id::text
LEFT JOIN employee e ON e.id = i."employeeId" LEFT JOIN leads l ON l.id = i."leadId"
JOIN check_in c ON c.interview_id = i.id AND c.outcome_code = 'hired'
WHERE i.deleted_at IS NULL AND v.deleted_at IS NULL AND c.answered_at > NOW() - interval '120 days' AND COALESCE(NULLIF(e.phone,''), l.phone) IS NOT NULL
GROUP BY 1,2,3,4,5,6,7,8`;
const SQL_CONTRATADOS_CONTACTO = `SELECT i.id::text iid,
  COALESCE(NULLIF(TRIM(e.name), ''), NULLIF(TRIM(l.name), ''), NULLIF(TRIM(CONCAT_WS(' ', l.first_name, l.last_name)), '')) cand_nombre,
  COALESCE(NULLIF(e.phone, ''), l.phone) cand_tel
FROM interview i JOIN vacancy v ON v.id = i."vacancyId"
LEFT JOIN employee e ON e.id = i."employeeId" LEFT JOIN leads l ON l.id = i."leadId"
JOIN LATERAL (SELECT MAX(c.answered_at) at FROM check_in c WHERE c.interview_id = i.id AND c.outcome_code = 'hired') ch ON ch.at IS NOT NULL
WHERE v.status = 'enable' AND v.deleted_at IS NULL AND i.deleted_at IS NULL AND i.employed IS NOT TRUE
  AND ch.at > NOW() - interval '60 days'`;
async function sqlFija(q) {
  const c = await getPool().connect();
  try { await c.query("BEGIN READ ONLY"); await c.query("SET LOCAL statement_timeout = 55000"); const r = await c.query(q); await c.query("COMMIT"); return r.rows; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
async function sql(query, maxRows) {
  const q = String(query || "").trim().replace(/;+\s*$/, "");
  if (!/^(with|select)\b/i.test(q) || q.includes(";")) { const e = new Error("Solo se permiten consultas de lectura (SELECT/WITH) de una sola instrucción"); e.status = 400; throw e; }
  // la página es pública: nunca se consultan las tablas con datos personales de candidatos
  if (/\bclabe\b/i.test(q) || /\b(leads|employee|employment|employment_history|cv_data|lead_devices|ai_work_enrollment|atlas_recorder|atlas_recorder_day|prepa_in_\w+)\b/i.test(q)) { const e = new Error("Tabla no disponible"); e.status = 400; throw e; }
  // consultas pesadas (riesgo, cancelaciones) pueden tardar; en la réplica de lectura a veces se cancelan y se reintentan
  for (let intento = 0; intento < 3; intento++) {
    const c = await getPool().connect();
    try {
      await c.query("BEGIN READ ONLY");
      await c.query(`SET LOCAL statement_timeout = ${Number(process.env.SQL_TIMEOUT_MS) || 55000}`);
      const r = await c.query(q);
      await c.query("COMMIT");
      return r.rows.slice(0, Math.min(Number(maxRows) || 5000, 20000));
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      if (/conflict with recovery|terminating connection|Connection terminated/i.test(String(e.message)) && intento < 2) { await new Promise(r => setTimeout(r, 1500)); continue; }
      throw e;
    } finally { c.release(); }
  }
}
module.exports = requireAuth(async (req, res) => {
  if (req.method !== "POST") return send(res, 405, { error:"method" });
  const { server, tool, args = {} } = await body(req);
  let payload;
  if (server === "Chambas" && tool === "contratados_contacto") payload = await cached("contratados_contacto", 10 * 60 * 1000, () => sqlFija(SQL_CONTRATADOS_CONTACTO));
  // (3.7) datos de cada contratación para las tareas de respuesta: fecha en que el candidato dijo “me contrataron”, nombre de la vacante
  // en el panel, reclutador asignado y correo de la cuenta. El candidato se identifica solo con un hash de su teléfono (no se manda ni el teléfono ni el nombre)
  else if (server === "Chambas" && tool === "contratados_fechas") payload = await cached("contratados_fechas", 10 * 60 * 1000, () => sqlFija(SQL_CONTRATADOS_FECHAS));
  else if (server === "Chambas" && tool === "execute_read_query") payload = await cached("sql:" + args.query + ":" + args.max_rows, 60 * 1000, () => sql(args.query, args.max_rows));
  else if (server === "Kapso" && KAPSO_TOOLS.has(tool)) {
    if (!process.env.KAPSO_API_KEY) throw new Error("Falta KAPSO_API_KEY");
    const url = process.env.KAPSO_MCP_URL || "https://api.kapso.ai/mcp", hdr = { "X-API-Key":process.env.KAPSO_API_KEY };
    if (tool === "kapso_inbox_read") {
      // kapso_inbox_read solo existe dentro de claude.ai: aquí se leen los mensajes de la conversación con list_whatsapp_messages
      const r = await callTool(url, hdr, "list_whatsapp_messages", { conversation_id:args.conversation_id, limit:100 });
      const data = Array.isArray(r && r.data) ? r.data : [];
      payload = { messages:data.map(m => {
        const k = m.kapso || {};
        const ts = Number(m.timestamp);
        return { created_at:ts ? new Date(ts * 1000).toISOString() : (m.created_at || ""), direction:k.direction || (m.from ? "inbound" : "outbound"),
          content:k.content || (m.text && m.text.body) || (m.button && m.button.text) || "", caption:(m.document && m.document.caption) || (m.image && m.image.caption) || "",
          message_type:m.type, has_media:!!k.has_media, filename:(m.document && m.document.filename) || (k.media_data && k.media_data.filename) || "", link:(m.document && m.document.link) || k.media_url || "" };
      }).reverse() };
    } else if (tool === "list_whatsapp_broadcasts") {
      // se adelgaza: solo lo que usa Comunicación (las estadísticas de cada broadcast y el texto de su plantilla)
      const r = await callTool(url, hdr, tool, args);
      const data = Array.isArray(r && r.data) ? r.data : [];
      payload = { data:data.map(b => { const t = b.whatsapp_template || {}; const comps = Array.isArray(t.components) ? t.components : [];
        const body = comps.find(c => c.type === "BODY"), bt = comps.find(c => c.type === "BUTTONS");
        return { id:b.id, name:b.name, status:b.status, created_at:b.created_at, phone_number_id:b.phone_number_id, total_recipients:b.total_recipients, sent_count:b.sent_count, delivered_count:b.delivered_count, read_count:b.read_count, responded_count:b.responded_count, failed_count:b.failed_count, pending_count:b.pending_count,
          template:{ name:t.name || "", text:(body && body.text) || t.content || "", buttons:bt && Array.isArray(bt.buttons) ? bt.buttons.map(x => x.text) : [] } }; }), meta:r && r.meta };
    } else payload = await callTool(url, hdr, tool, args);
  }
  else if (server === "Slack" && tool === "slack_search_public") payload = await searchChannel(args);
  else if (server === "Slack" && tool === "crm_post_message") payload = await postTodo(args);
  else if (server === "Slack" && tool === "slack_read_channel") payload = await searchChannel({ query:`in:<#${String(args.channel_id || "").replace(/[^A-Z0-9]/g, "")}>`, after:args.oldest });
  else if (server === "Google Drive" && tool === "download_file_content") {
    const allowedId = process.env.REVENUE_SHEET_ID || "1rzLd59jFMvJgFbDYyaTTnYhOTLYHbeIm8xGx-6btLm4";
    if (args.fileId !== allowedId) return send(res, 403, { error:"archivo_no_permitido" });
    payload = { content:await cached("xlsx:" + args.fileId, 5 * 60 * 1000, () => exportXlsx(args.fileId)), mimeType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
  }
  else return send(res, 403, { error:"herramienta_no_permitida", server, tool });
  send(res, 200, { payload });
});
