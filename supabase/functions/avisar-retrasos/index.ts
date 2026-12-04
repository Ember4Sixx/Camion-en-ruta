// =====================================================================
// Camión En Ruta · función "avisar-retrasos" (Supabase Edge Function)
//
// Supabase la llama cada 30 segundos (ver db/cron_avisos_retraso.sql). Manda notificaciones a los
// celulares que activaron los avisos en vecinos.html cuando:
//   · RETRASO / ADELANTO / CERCA: igual que antes (según el horario y la cercanía a la zona).
//   · TRAMO:    el vecino eligió su TRAMO (una calle tiene varios y el camión pasa por cada uno a otra
//               hora) y es MUY PROBABLE que el camión llegue a ESE tramo en los próximos RADIO_TRAMOS
//               tramos (probabilidad aprendida del recorrido real: transiciones_tramo). Los celulares
//               viejos sin tramo siguen funcionando por calle.
//   · SIN SERVICIO: si estado_servicio() dice "sin_servicio" se PAUSAN los demás avisos y cada vecino
//               recibe UN aviso al día con la hora a la que suele pasar el camión por SU tramo
//               (horas_tipicas_tramos). Quien no tiene tramo recibe la de su calle o la hora de inicio.
// "Cerca" = dentro de la zona o a CERCA_METROS (300) o menos de su borde.
//
// Secretos: VAPID_PUBLICA, VAPID_PRIVADA, VAPID_CONTACTO, CLAVE_PRUEBA (opcional: el panel usa la sesión
//   del administrador), TOLERANCIA_MIN (15), RADIO_TRAMOS (3), UMBRAL_PROB (0.7), DETENIDO_MIN (4),
//   CERCA_METROS (300), URL_PAGINA.
//
// Avisos manuales (administrador con sesión, o con CLAVE_PRUEBA):
//   {"prueba": true, "tipo": "retraso" | "adelanto" | "cerca" | "calle" | "sin_servicio"}
//   {"prueba": true, "tipo": "personalizado", "titulo": "...", "cuerpo": "..."}
//   {"prueba": true, "contar": true}   -> cuántos celulares lo recibirían
// Las pruebas no se anotan en avisos_retraso: no bloquean los avisos reales.
// =====================================================================
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const TOLERANCIA_MIN = Number(Deno.env.get("TOLERANCIA_MIN") ?? "15");
const VENTANA_ADELANTO_MIN = 120;
const RECIENTE_MIN = 5;
const CERCA_METROS = Number(Deno.env.get("CERCA_METROS") ?? "300");
const RADIO_TRAMOS = Number(Deno.env.get("RADIO_TRAMOS") ?? "3");
const UMBRAL_PROB = Number(Deno.env.get("UMBRAL_PROB") ?? "0.7");
const DETENIDO_MIN = Number(Deno.env.get("DETENIDO_MIN") ?? "4");
const REPETIR_MIN = 60;
const LIMA_UTC_MIN = -300;
const URL_PAGINA = Deno.env.get("URL_PAGINA") ?? "https://ember4sixx.github.io/Camion-en-ruta/vecinos.html";

// ---------- Cálculo del retraso (sin internet: fácil de probar) ----------

type Horario = { ruta_id: string; dias: number[] | string | null; hora_inicio: string; hora_fin: string };
type Posicion = { ruta_id: string; lat: number; lng: number; actualizado: string };
type Retraso = { ruta_id: string; hora_inicio: string; minutos: number };
type Aviso = Retraso & { tipo: "retraso" | "adelanto" | "cerca" };
type Mensaje = { titulo: string; cuerpo: string; url: string; tag: string };
type Poligono = number[][][];

export function horaLima(ahora: Date) {
  const l = new Date(ahora.getTime() + LIMA_UTC_MIN * 60_000);
  return {
    fecha: l.toISOString().slice(0, 10),
    dia: l.getUTCDay(),
    minutos: l.getUTCHours() * 60 + l.getUTCMinutes(),
  };
}

const NUM_DIA: Record<string, number> = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6 };
export function diasANumeros(d: unknown): number[] {
  if (Array.isArray(d)) return d.map(Number);
  return String(d ?? "")
    .replace(/[{}\[\]"]/g, "")
    .split(/[,;\/\s]+/)
    .map((x) => x.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""))
    .filter(Boolean)
    .map((x) => (x in NUM_DIA ? NUM_DIA[x] : Number(x)))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
}

export function aMinutos(hora: string): number {
  const [h, m] = hora.split(":").map(Number);
  return h * 60 + m;
}

/** "20:35" -> "8:35 p. m." */
export function hora12(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, "0")} ${h >= 12 ? "p. m." : "a. m."}`;
}

/** "Calle X · entre A y B" -> "Calle X (entre A y B)" */
export function nombreBonito(n: string): string {
  const p = n.split(" · ");
  return p.length > 1 ? p[0] + " (" + p.slice(1).join(", ") + ")" : n;
}

// ---------- Cercanía a la zona ----------

export function distanciaZonaM(lat: number, lng: number, zona: Poligono): number {
  const k = Math.cos((lat * Math.PI) / 180);
  const aXY = (c: number[]) => [(c[0] - lng) * 111_320 * k, (c[1] - lat) * 110_574];
  const anillo = (zona[0] ?? []).map(aXY);
  if (anillo.length < 3) return Infinity;
  let dentro = false;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [xi, yi] = anillo[i], [xj, yj] = anillo[j];
    if ((yi > 0) !== (yj > 0) && 0 < ((xj - xi) * (0 - yi)) / (yj - yi) + xi) dentro = !dentro;
  }
  if (dentro) return 0;
  let mejor = Infinity;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [x1, y1] = anillo[j], [x2, y2] = anillo[i];
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, (-x1 * dx - y1 * dy) / l2));
    mejor = Math.min(mejor, Math.hypot(x1 + t * dx, y1 + t * dy));
  }
  return mejor;
}

export function rutasCerca(ahora: Date, posiciones: Posicion[], zonas: Poligono[], radio = CERCA_METROS): Set<string> {
  const out = new Set<string>();
  for (const p of posiciones) {
    if (Date.parse(p.actualizado) < ahora.getTime() - RECIENTE_MIN * 60_000) continue;
    if (zonas.some((z) => distanciaZonaM(p.lat, p.lng, z) <= radio)) out.add(p.ruta_id);
  }
  return out;
}

// ---------- Cálculo de los avisos (sin internet: fácil de probar) ----------
const claveAviso = (tipo: string, ruta: string, turno: string) => tipo + "|" + ruta + "|" + turno;

export function rutasRetrasadas(
  ahora: Date, horarios: Horario[], cercanas: Set<string>, avisados: Set<string>, tolerancia = TOLERANCIA_MIN,
): Retraso[] {
  const { dia, minutos } = horaLima(ahora);
  const out: Retraso[] = [];
  for (const h of horarios) {
    if (!diasANumeros(h.dias).includes(dia)) continue;
    const ini = aMinutos(h.hora_inicio), fin = aMinutos(h.hora_fin);
    if (minutos < ini + tolerancia) continue;
    if (fin > ini && minutos >= fin) continue;
    const turno = h.hora_inicio.slice(0, 5);
    if (avisados.has(claveAviso("retraso", h.ruta_id, turno))) continue;
    if (avisados.has(claveAviso("cerca", h.ruta_id, turno))) continue;
    if (cercanas.has(h.ruta_id)) continue;
    out.push({ ruta_id: h.ruta_id, hora_inicio: turno, minutos: minutos - ini });
  }
  return out;
}

export function rutasAdelantadas(
  ahora: Date, horarios: Horario[], cercanas: Set<string>, avisados: Set<string>, tolerancia = TOLERANCIA_MIN,
): Retraso[] {
  const { dia, minutos } = horaLima(ahora);
  const out: Retraso[] = [];
  for (const h of horarios) {
    if (!diasANumeros(h.dias).includes(dia)) continue;
    const ini = aMinutos(h.hora_inicio);
    if (minutos < ini - VENTANA_ADELANTO_MIN || minutos > ini - tolerancia) continue;
    const turno = h.hora_inicio.slice(0, 5);
    if (avisados.has(claveAviso("adelanto", h.ruta_id, turno))) continue;
    if (!cercanas.has(h.ruta_id)) continue;
    out.push({ ruta_id: h.ruta_id, hora_inicio: turno, minutos: ini - minutos });
  }
  return out;
}

export function rutasLlegando(
  ahora: Date, horarios: Horario[], cercanas: Set<string>, avisados: Set<string>,
): Retraso[] {
  const { dia, minutos } = horaLima(ahora);
  const out: Retraso[] = [];
  for (const ruta of cercanas) {
    const deHoy = horarios.filter((h) => h.ruta_id === ruta && diasANumeros(h.dias).includes(dia));
    let turno = "00:00", ini = 0;
    if (deHoy.length) {
      const h = deHoy.reduce((a, b) =>
        Math.abs(aMinutos(b.hora_inicio) - minutos) < Math.abs(aMinutos(a.hora_inicio) - minutos) ? b : a);
      turno = h.hora_inicio.slice(0, 5);
      ini = aMinutos(h.hora_inicio);
    }
    if (avisados.has(claveAviso("cerca", ruta, turno))) continue;
    out.push({ ruta_id: ruta, hora_inicio: turno, minutos: minutos - ini });
  }
  return out;
}

export function mensajeDe(a: Aviso, prueba = false): Mensaje {
  const extra = prueba ? " (prueba)" : "";
  if (a.tipo === "cerca") {
    return {
      titulo: `Camión cerca · ${a.ruta_id}${extra}`,
      cuerpo: "El camión recolector ya está cerca de tu zona. Saca tus residuos ahora.",
      url: URL_PAGINA, tag: `cerca-${a.ruta_id}`,
    };
  }
  if (a.tipo === "adelanto") {
    return {
      titulo: `Camión adelantado · ${a.ruta_id}${extra}`,
      cuerpo: `El camión llegó antes de su hora: debía salir a las ${a.hora_inicio} y ya está cerca de tu zona (${a.minutos} min antes).`,
      url: URL_PAGINA, tag: `adelanto-${a.ruta_id}`,
    };
  }
  return {
    titulo: `Camión retrasado · ${a.ruta_id}${extra}`,
    cuerpo: `El camión debía salir a las ${a.hora_inicio} y todavía no llega a tu zona (${a.minutos} min de retraso). Mira el mapa para ver cuándo llega.`,
    url: URL_PAGINA, tag: `retraso-${a.ruta_id}`,
  };
}

/**
 * Aviso "hoy no hay seguimiento". `lugar` = tramo o calle del vecino (nombre bonito) y `hora` = HH:MM a la
 * que el camión suele pasar por ahí (o la hora de inicio del horario si no se conoce: `esTipica` = false).
 */
export function mensajeSinServicio(lugar: string | null, hora: string, esTipica: boolean, prueba = false): Mensaje {
  const base = "Hoy trabaja un reemplazo del conductor y el mapa en vivo no funcionará.";
  return {
    titulo: `Hoy no hay seguimiento del camión${prueba ? " (prueba)" : ""}`,
    cuerpo: lugar && esTipica
      ? `${base} El camión suele pasar por ${lugar} alrededor de las ${hora12(hora)}: baja tu basura unos minutos antes.`
      : `${base} El camión sale a las ${hora12(hora)}: ten tu basura lista desde esa hora.`,
    url: URL_PAGINA, tag: "sin-servicio",
  };
}

// ---------- Aviso "el camión llega a tu cuadra (o calle)" (aprende el recorrido real) ----------

type Suscrito = { endpoint: string; calle_id: string | null; ruta_id: string | null; tramo_id?: string | null };
type AvanceFila = { ruta_id: string; tramo_id: string; estado: string; actualizado: string };
type Transicion = { ruta_id: string; desde: string; hasta: string; dias: number };
type Siguientes = Map<string, { hasta: string; p: number }[]>;
type AvisoCalle = { endpoint: string; ruta_id: string; calle_id: string; tramo_id?: string; faltan: number; prob: number };

export function tramosActuales(
  avance: AvanceFila[], desde: Date, ahora: Date, detenidoMin = DETENIDO_MIN,
): { actual: Map<string, string[]>; detenidas: string[] } {
  const porRuta = new Map<string, AvanceFila[]>();
  for (const f of avance) {
    if (f.estado !== "verde" || Date.parse(f.actualizado) < desde.getTime()) continue;
    (porRuta.get(f.ruta_id) ?? porRuta.set(f.ruta_id, []).get(f.ruta_id)!).push(f);
  }
  const actual = new Map<string, string[]>(), detenidas: string[] = [];
  for (const [ruta, filas] of porRuta) {
    const ultimo = Math.max(...filas.map((f) => Date.parse(f.actualizado)));
    if (ultimo < ahora.getTime() - detenidoMin * 60_000) detenidas.push(ruta);
    else actual.set(ruta, filas.map((f) => f.tramo_id));
  }
  return { actual, detenidas };
}

export function siguientesDe(trans: Transicion[]): Siguientes {
  const out: Siguientes = new Map();
  const total = new Map<string, number>();
  for (const t of trans) if (t.desde !== t.hasta) total.set(t.ruta_id + "|" + t.desde, (total.get(t.ruta_id + "|" + t.desde) ?? 0) + t.dias);
  for (const t of trans) {
    if (t.desde === t.hasta) continue;
    const k = t.ruta_id + "|" + t.desde;
    (out.get(k) ?? out.set(k, []).get(k)!).push({ hasta: t.hasta, p: t.dias / total.get(k)! });
  }
  return out;
}

export function probPorPaso(ruta: string, cur: string, objetivos: Set<string>, sig: Siguientes, pasos = RADIO_TRAMOS): number[] {
  let dist = new Map<string, number>([[cur, 1]]);
  const hits: number[] = [];
  for (let k = 0; k < pasos; k++) {
    const nueva = new Map<string, number>();
    let hit = 0;
    for (const [t, p] of dist) {
      for (const s of sig.get(ruta + "|" + t) ?? []) {
        const q = p * s.p;
        if (objetivos.has(s.hasta)) hit += q; else nueva.set(s.hasta, (nueva.get(s.hasta) ?? 0) + q);
      }
    }
    hits.push(hit);
    dist = nueva;
  }
  return hits;
}

/**
 * A qué vecinos avisar ahora. Con tramo_id: el objetivo es ESE tramo. Sin tramo_id (celulares viejos):
 * el objetivo son todos los tramos de su calle. Se avisa si la probabilidad de que el camión llegue en los
 * próximos `pasos` tramos es >= `umbral`, o si ya está en el objetivo. `recientes`: claves "endpoint|calle".
 */
export function avisosPorCalle(
  actual: Map<string, string[]>, subs: Suscrito[], tramoCalle: Map<string, string>, sig: Siguientes,
  recientes: Set<string>, pasos = RADIO_TRAMOS, umbral = UMBRAL_PROB,
): AvisoCalle[] {
  const tramosDe = new Map<string, Set<string>>();
  for (const [tramo, calle] of tramoCalle) (tramosDe.get(calle) ?? tramosDe.set(calle, new Set()).get(calle)!).add(tramo);
  const out: AvisoCalle[] = [];
  for (const [ruta, curs] of actual) {
    const memo = new Map<string, { faltan: number; prob: number } | null>();
    for (const s of subs) {
      const lugar = s.tramo_id || s.calle_id;
      if (!lugar || (s.ruta_id && s.ruta_id !== ruta)) continue;
      if (recientes.has(s.endpoint + "|" + (s.calle_id ?? ""))) continue;
      if (!memo.has(lugar)) {
        const obj = s.tramo_id ? new Set<string>([s.tramo_id]) : (tramosDe.get(s.calle_id!) ?? new Set<string>());
        if (curs.some((c) => obj.has(c))) memo.set(lugar, { faltan: 0, prob: 1 });
        else {
          let mejor: { faltan: number; prob: number } | null = null;
          for (const cur of curs) {
            const hits = probPorPaso(ruta, cur, obj, sig, pasos);
            const prob = hits.reduce((a, b) => a + b, 0);
            if (prob >= umbral && (!mejor || prob > mejor.prob)) {
              mejor = { faltan: hits.indexOf(Math.max(...hits)) + 1, prob };
            }
          }
          memo.set(lugar, mejor);
        }
      }
      const r = memo.get(lugar);
      if (r) out.push({ endpoint: s.endpoint, ruta_id: ruta, calle_id: s.calle_id ?? "", tramo_id: s.tramo_id ?? undefined, faltan: r.faltan, prob: r.prob });
    }
  }
  return out;
}

export function mensajeCalle(nombre: string, faltan: number, prueba = false): Mensaje {
  return {
    titulo: `El camión llega a tu cuadra${prueba ? " (prueba)" : ""}`,
    cuerpo: faltan === 0
      ? `El camión está pasando por ${nombre}. Saca tus residuos ahora.`
      : `El camión va hacia ${nombre}: ${faltan === 1 ? "falta 1 cuadra" : `faltan ${faltan} cuadras`} para que llegue. Ve sacando tus residuos.`,
    url: URL_PAGINA, tag: "calle-" + nombre,
  };
}

// ---------- Envío de notificaciones ----------

type Suscripcion = { endpoint: string; p256dh: string; auth: string };

// deno-lint-ignore no-explicit-any
async function enviar(sb: any, rutaId: string | null, msg: Mensaje, soloSinCalle = false) {
  let q = sb.from("suscripciones_push").select("endpoint,p256dh,auth");
  if (rutaId) q = q.or(`ruta_id.is.null,ruta_id.eq."${rutaId.replace(/"/g, "")}"`);
  if (soloSinCalle) q = q.is("calle_id", null); // quien eligió tramo/calle recibe solo el aviso de su lugar
  const { data, error } = await q;
  if (error) throw new Error("No se pudieron leer las suscripciones: " + error.message);
  return await mandar(sb, (data ?? []) as Suscripcion[], msg);
}

// deno-lint-ignore no-explicit-any
async function mandar(sb: any, subs: Suscripcion[], msg: Mensaje) {
  let enviados = 0, borrados = 0, fallidos = 0;
  const vencidos: string[] = [];
  const payload = JSON.stringify(msg);
  for (let i = 0; i < subs.length; i += 20) {
    const lote = subs.slice(i, i + 20);
    const res = await Promise.allSettled(lote.map((s) =>
      webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3 * 3600, urgency: "high" })
    ));
    res.forEach((r, k) => {
      if (r.status === "fulfilled") enviados++;
      else {
        const code = (r.reason as { statusCode?: number })?.statusCode;
        if (code === 404 || code === 410) vencidos.push(lote[k].endpoint);
        else fallidos++;
      }
    });
  }
  if (vencidos.length) {
    await sb.from("suscripciones_push").delete().in("endpoint", vencidos);
    borrados = vencidos.length;
  }
  return { suscritos: subs.length, enviados, borrados, fallidos };
}

/**
 * Aviso "hoy no hay seguimiento": cada vecino recibe la hora a la que el camión suele pasar por SU tramo
 * (horas_tipicas_tramos). Sin tramo: la de su calle (hora_tipica_calle) o, si no hay datos, la hora de inicio.
 */
// deno-lint-ignore no-explicit-any
async function avisarSinServicio(sb: any, ruta: string, turno: string) {
  const [su, ca, tr, hz] = await Promise.all([
    sb.from("suscripciones_push").select("endpoint,p256dh,auth,calle_id,tramo_id").or(`ruta_id.is.null,ruta_id.eq."${ruta.replace(/"/g, "")}"`),
    sb.from("calles").select("id,nombre"),
    sb.from("tramos").select("id,nombre"),
    sb.rpc("horas_tipicas_tramos", { p_ruta: ruta }),
  ]);
  if (su.error) throw new Error("No se pudieron leer las suscripciones: " + su.error.message);
  const horas = (hz.error ? {} : (hz.data ?? {})) as Record<string, string>;
  const nomCalle = new Map((ca.data ?? []).map((c: { id: string; nombre: string }) => [c.id, c.nombre]));
  const nomTramo = new Map((tr.data ?? []).map((t: { id: string; nombre: string }) => [t.id, t.nombre]));
  const horaCalle = new Map<string, string | null>();
  const grupos = new Map<string, { lugar: string | null; hora: string | null; subs: Suscripcion[] }>();
  for (const s of (su.data ?? []) as (Suscripcion & { calle_id: string | null; tramo_id: string | null })[]) {
    let lugar: string | null = null, hora: string | null = null;
    if (s.tramo_id && nomTramo.has(s.tramo_id)) {
      lugar = nombreBonito(String(nomTramo.get(s.tramo_id)));
      hora = horas[s.tramo_id] ?? null;
    } else if (s.calle_id) {
      lugar = (nomCalle.get(s.calle_id) as string | undefined) ?? "tu calle";
      if (!horaCalle.has(s.calle_id)) {
        const r = await sb.rpc("hora_tipica_calle", { p_calle: s.calle_id, p_ruta: ruta });
        horaCalle.set(s.calle_id, r.error ? null : (r.data as string | null));
      }
      hora = horaCalle.get(s.calle_id) ?? null;
    }
    const k = (lugar ?? "-") + "|" + (hora ?? "-");
    (grupos.get(k) ?? grupos.set(k, { lugar, hora, subs: [] }).get(k)!).subs.push(s);
  }
  const out: unknown[] = [];
  for (const g of grupos.values()) {
    const msg = mensajeSinServicio(g.lugar, g.hora ?? turno, !!(g.lugar && g.hora));
    out.push({ lugar: g.lugar, hora: g.hora, ...(await mandar(sb, g.subs, msg)) });
  }
  return out;
}

/** ¿Quien llama es un administrador con sesión iniciada en el panel? (el cron usa la clave pública: no lo es) */
// deno-lint-ignore no-explicit-any
async function esAdmin(req: Request, sb: any): Promise<boolean> {
  const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!tok) return false;
  const { data, error } = await sb.auth.getUser(tok);
  if (error || !data?.user) return false;
  const r = await sb.from("admins").select("user_id").eq("user_id", data.user.id).maybeSingle();
  return !!r.data;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- La función ----------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const publica = Deno.env.get("VAPID_PUBLICA"), privada = Deno.env.get("VAPID_PRIVADA");
    if (!publica || !privada) return json({ error: "Faltan los secretos VAPID_PUBLICA y VAPID_PRIVADA" }, 500);
    webpush.setVapidDetails(Deno.env.get("VAPID_CONTACTO") ?? "mailto:camionenruta@example.com", publica, privada);
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    let cuerpo: Record<string, unknown> = {};
    try { cuerpo = await req.json(); } catch { /* sin cuerpo */ }

    // Avisos manuales y de prueba: solo administradores con sesión, o con la CLAVE_PRUEBA
    if (cuerpo.prueba === true) {
      const clave = Deno.env.get("CLAVE_PRUEBA");
      const admin = await esAdmin(req, sb);
      if (!admin && (!clave || cuerpo.clave !== clave)) return json({ error: "No autorizado" }, 401);
      if (cuerpo.contar === true) {
        const { count, error } = await sb.from("suscripciones_push").select("endpoint", { count: "exact", head: true });
        if (error) throw new Error(error.message);
        return json({ suscritos: count ?? 0 });
      }
      const tipo = cuerpo.tipo === "retraso" || cuerpo.tipo === "adelanto" || cuerpo.tipo === "cerca" ? cuerpo.tipo : null;
      if (cuerpo.tipo === "calle") {
        const r = await enviar(sb, null, mensajeCalle("tu cuadra", 2, true));
        return json({ prueba: true, tipo: "calle", ...r });
      }
      if (cuerpo.tipo === "sin_servicio") {
        const { data } = await sb.from("horarios").select("hora_inicio").order("hora_inicio").limit(1);
        const r = await enviar(sb, null, mensajeSinServicio("tu cuadra", String(data?.[0]?.hora_inicio ?? "19:00").slice(0, 5), true, true));
        return json({ prueba: true, tipo: "sin_servicio", ...r });
      }
      if (cuerpo.tipo === "personalizado") {
        if (!admin) return json({ error: "Solo administradores" }, 401);
        const titulo = String(cuerpo.titulo ?? "").trim().slice(0, 80), texto = String(cuerpo.cuerpo ?? "").trim().slice(0, 300);
        if (!titulo || !texto) return json({ error: "Falta el título o el mensaje" }, 400);
        const r = await enviar(sb, null, { titulo, cuerpo: texto, url: URL_PAGINA, tag: "admin" });
        return json({ prueba: true, tipo: "personalizado", ...r });
      }
      let msg: Mensaje = {
        titulo: "Camión En Ruta · prueba",
        cuerpo: "Si ves esto, los avisos funcionan.",
        url: URL_PAGINA, tag: "prueba",
      };
      if (tipo) {
        const { data } = await sb.from("horarios").select("ruta_id,hora_inicio").order("hora_inicio").limit(1);
        const h = data?.[0] ?? { ruta_id: "Ruta 1", hora_inicio: "19:00" };
        msg = mensajeDe({ tipo, ruta_id: h.ruta_id, hora_inicio: String(h.hora_inicio).slice(0, 5), minutos: 20 }, true);
      }
      const r = await enviar(sb, null, msg);
      return json({ prueba: true, tipo: tipo ?? "general", ...r });
    }

    const ahora = new Date();
    const { fecha } = horaLima(ahora);
    const [h, p, a, z, sv] = await Promise.all([
      sb.from("horarios").select("ruta_id,dias,hora_inicio,hora_fin"),
      sb.from("posicion_camion").select("ruta_id,lat,lng,actualizado"),
      sb.from("avisos_retraso").select("ruta_id,hora_inicio,tipo").eq("fecha", fecha),
      sb.from("zonas").select("geom"),
      sb.rpc("estado_servicio"),
    ]);
    for (const r of [h, p, a, z]) if (r.error) throw new Error(r.error.message);
    const avisados = new Set((a.data ?? []).map((x) => claveAviso(x.tipo, x.ruta_id, String(x.hora_inicio).slice(0, 5))));

    // Hoy no hay seguimiento: se pausan los demás avisos y se manda UN aviso por día con la hora de cada tramo.
    const servicio = sv.error ? null : (sv.data as { nivel: string; motivo: string | null; ruta: string; hora_inicio: string | null } | null);
    if (servicio?.nivel === "sin_servicio") {
      const turno = servicio.hora_inicio ?? "00:00";
      let aviso: unknown = null;
      if (!avisados.has(claveAviso("sin_servicio", servicio.ruta, turno))) {
        const ins = await sb.from("avisos_retraso").insert({ ruta_id: servicio.ruta, fecha, hora_inicio: turno, tipo: "sin_servicio" });
        if (!ins.error) {
          const envio = await avisarSinServicio(sb, servicio.ruta, turno);
          const enviados = envio.reduce((s, x) => s + ((x as { enviados: number }).enviados ?? 0), 0);
          await sb.from("avisos_retraso").update({ destinatarios: enviados })
            .match({ ruta_id: servicio.ruta, fecha, hora_inicio: turno, tipo: "sin_servicio" });
          aviso = envio;
        }
      }
      return json({ hora_lima: horaLima(ahora), sin_servicio: servicio, aviso_sin_servicio: aviso, pausados: ["retraso", "adelanto", "cerca", "calle"] });
    }

    const zonas = (z.data ?? []).map((x) => x.geom?.coordinates as Poligono).filter(Boolean);
    const cercanas = rutasCerca(ahora, p.data ?? [], zonas);
    const avisos: Aviso[] = [
      ...rutasRetrasadas(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "retraso" as const })),
      ...rutasAdelantadas(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "adelanto" as const })),
      ...rutasLlegando(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "cerca" as const })),
    ];

    const retrasos: unknown[] = [], adelantos: unknown[] = [], llegadas: unknown[] = [];
    for (const r of avisos) {
      const ins = await sb.from("avisos_retraso").insert({ ruta_id: r.ruta_id, fecha, hora_inicio: r.hora_inicio, tipo: r.tipo });
      if (ins.error) continue;
      const envio = await enviar(sb, r.ruta_id, mensajeDe(r), r.tipo !== "retraso"); // "cerca" y "adelanto": solo a quien no eligió lugar
      await sb.from("avisos_retraso").update({ destinatarios: envio.enviados })
        .match({ ruta_id: r.ruta_id, fecha, hora_inicio: r.hora_inicio, tipo: r.tipo });
      (r.tipo === "adelanto" ? adelantos : r.tipo === "cerca" ? llegadas : retrasos).push({ ...r, ...envio });
    }

    // Avisos "el camión llega a tu cuadra" (según el recorrido que el sistema aprendió)
    const inicioDia = new Date(Date.parse(fecha + "T00:00:00Z") - LIMA_UTC_MIN * 60_000);
    const hace = new Date(ahora.getTime() - REPETIR_MIN * 60_000).toISOString();
    const [tr, av, ca, su, avv, tz] = await Promise.all([
      sb.from("tramos").select("id,calle_id,nombre"),
      sb.from("avance_tramos").select("ruta_id,tramo_id,estado,actualizado").eq("estado", "verde").gte("actualizado", inicioDia.toISOString()),
      sb.from("calles").select("id,nombre"),
      sb.from("suscripciones_push").select("endpoint,p256dh,auth,ruta_id,calle_id,tramo_id").not("calle_id", "is", null),
      sb.from("avisos_vecino").select("endpoint,calle_id").gte("enviado", hace),
      sb.from("transiciones_tramo").select("ruta_id,desde,hasta,dias"),
    ]);
    for (const r of [tr, av, ca, su, avv, tz]) if (r.error) throw new Error(r.error.message);
    const tramoCalle = new Map((tr.data ?? []).map((t) => [t.id as string, t.calle_id as string]));
    const nomTramo = new Map((tr.data ?? []).map((t) => [t.id as string, t.nombre as string]));
    const activas = new Set((p.data ?? []).filter((x) => Date.parse(x.actualizado) >= ahora.getTime() - RECIENTE_MIN * 60_000).map((x) => x.ruta_id));
    const verdes = tramosActuales(av.data ?? [], inicioDia, ahora);
    const actual = new Map([...verdes.actual].filter(([ruta]) => activas.has(ruta)));
    const recientes = new Set((avv.data ?? []).map((x) => x.endpoint + "|" + x.calle_id));
    const pendientes = avisosPorCalle(actual, su.data ?? [], tramoCalle, siguientesDe(tz.data ?? []), recientes);
    const nombreCalle = new Map((ca.data ?? []).map((c) => [c.id as string, c.nombre as string]));
    const subDe = new Map((su.data ?? []).map((x) => [x.endpoint as string, x]));
    // Un mensaje por tramo (o calle) y ruta, para todos los vecinos que lo eligieron
    const grupos = new Map<string, AvisoCalle[]>();
    for (const x of pendientes) {
      const k = (x.tramo_id ?? x.calle_id) + "|" + x.ruta_id + "|" + x.faltan;
      (grupos.get(k) ?? grupos.set(k, []).get(k)!).push(x);
    }
    const hora = Math.floor(horaLima(ahora).minutos / 60);
    const calles: unknown[] = [];
    for (const lista of grupos.values()) {
      const ok: Suscripcion[] = [];
      for (const x of lista) {
        // Se anota antes de mandar (si dos ejecuciones coinciden, solo una lo logra)
        const ins = await sb.from("avisos_vecino").insert({ endpoint: x.endpoint, ruta_id: x.ruta_id, fecha, pasada: hora, calle_id: x.calle_id });
        if (!ins.error) ok.push(subDe.get(x.endpoint) as Suscripcion);
      }
      if (!ok.length) continue;
      const x0 = lista[0];
      const nombre = x0.tramo_id && nomTramo.has(x0.tramo_id) ? nombreBonito(nomTramo.get(x0.tramo_id)!) : (nombreCalle.get(x0.calle_id) ?? "tu calle");
      const envio = await mandar(sb, ok, mensajeCalle(nombre, x0.faltan));
      calles.push({ tramo: x0.tramo_id ?? null, calle: x0.calle_id, ruta: x0.ruta_id, faltan: x0.faltan, prob: Math.round(x0.prob * 100) + "%", ...envio });
    }
    return json({
      hora_lima: horaLima(ahora), horarios: (h.data ?? []).length, servicio: servicio?.nivel ?? null, retrasos, adelantos, llegadas, cerca: [...cercanas], calles,
      tramos_actuales: Object.fromEntries(actual), detenidas: verdes.detenidas,
    });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
