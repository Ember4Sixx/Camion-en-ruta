// =====================================================================
// Camión En Ruta · función "avisar-retrasos" (Supabase Edge Function)
//
// Supabase la llama cada minuto (ver db/cron_avisos_retraso.sql). Revisa los
// horarios de hoy y manda una notificación a los celulares que activaron los
// avisos en vecinos.html cuando:
//   · RETRASO:  pasaron TOLERANCIA_MIN minutos desde la hora de inicio de una
//               ruta y el camión todavía no llegó cerca de la zona.
//   · ADELANTO: faltan TOLERANCIA_MIN minutos o más para la hora de inicio y el
//               camión YA está cerca de la zona (llegó antes).
//   · CERCA:    el camión llegó cerca de la zona (a cualquier hora, antes o después del horario).
//   · CALLE:    el vecino eligió su calle al activar los avisos y el camión está a RADIO_TRAMOS
//               tramos o menos de llegar a ella (por el avance real del camión, tabla avance_tramos).
// "Cerca" = dentro de la zona (tabla zonas) o a CERCA_METROS (300 por defecto) o menos de su borde.
// Avisa UNA sola vez por ruta, turno y tipo (tabla avisos_retraso).
//
// Secretos que necesita (Supabase > Edge Functions > Secrets):
//   VAPID_PUBLICA, VAPID_PRIVADA  -> las claves de notificaciones (npx web-push generate-vapid-keys)
//   VAPID_CONTACTO                -> "mailto:" + un correo del equipo
//   CLAVE_PRUEBA                  -> una palabra secreta para mandar avisos de prueba
//   TOLERANCIA_MIN (opcional)     -> minutos de tolerancia, por defecto 15
//   RADIO_TRAMOS (opcional)       -> aviso de calle: cuántos tramos antes, por defecto 4
//   CERCA_METROS (opcional)       -> a cuántos metros de la zona se considera "cerca", por defecto 300
// SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY ya los pone Supabase solo.
//
// Aviso de prueba (editor de la función > "Test", o el botón del modo demo de index.html):
//   {"prueba": true, "clave": "<CLAVE_PRUEBA>"}                       -> aviso genérico
//   {"prueba": true, "clave": "<CLAVE_PRUEBA>", "tipo": "retraso"}     -> simula un aviso de retraso
//   {"prueba": true, "clave": "<CLAVE_PRUEBA>", "tipo": "adelanto"}    -> simula un aviso de adelanto
//   {"prueba": true, "clave": "<CLAVE_PRUEBA>", "tipo": "cerca"}       -> simula un aviso de camión cerca
//   {"prueba": true, "clave": "<CLAVE_PRUEBA>", "tipo": "calle"}       -> simula un aviso de camión llegando a tu calle
// Las pruebas no se anotan en avisos_retraso: no bloquean los avisos reales.
// =====================================================================
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const TOLERANCIA_MIN = Number(Deno.env.get("TOLERANCIA_MIN") ?? "15");
const VENTANA_ADELANTO_MIN = 120; // se vigila si llega antes desde 2 horas antes de la hora de inicio
const RECIENTE_MIN = 5;      // la ubicación tiene que ser de los últimos 5 min: el camión está andando AHORA
const CERCA_METROS = Number(Deno.env.get("CERCA_METROS") ?? "300"); // "cerca de la zona" = dentro de la zona o a menos de estos metros de su borde
const RADIO_TRAMOS = Number(Deno.env.get("RADIO_TRAMOS") ?? "4"); // aviso de calle: cuántos tramos antes de llegar
const HUECO_PASADA = 8;      // dos tramos de una misma calle a más de 8 tramos de distancia son otra "pasada" del camión
const LIMA_UTC_MIN = -300;   // Perú: UTC-5 todo el año (no hay horario de verano)
const URL_PAGINA = Deno.env.get("URL_PAGINA") ?? "https://ember4sixx.github.io/Camion-en-ruta/vecinos.html";

// ---------- Cálculo del retraso (sin internet: fácil de probar) ----------

type Horario = { ruta_id: string; dias: number[] | string | null; hora_inicio: string; hora_fin: string };
type Posicion = { ruta_id: string; lat: number; lng: number; actualizado: string };
type Retraso = { ruta_id: string; hora_inicio: string; minutos: number };
type Aviso = Retraso & { tipo: "retraso" | "adelanto" | "cerca" };
type Mensaje = { titulo: string; cuerpo: string; url: string; tag: string };
type Poligono = number[][][]; // GeoJSON Polygon: anillos de [lng, lat]

/** Fecha, día de la semana (0 = domingo) y minutos del día en hora de Lima. */
export function horaLima(ahora: Date) {
  const l = new Date(ahora.getTime() + LIMA_UTC_MIN * 60_000);
  return {
    fecha: l.toISOString().slice(0, 10),
    dia: l.getUTCDay(),
    minutos: l.getUTCHours() * 60 + l.getUTCMinutes(),
  };
}

/**
 * Días del horario como números 0-6 (0 = domingo). En la tabla pueden venir como texto
 * ("Lunes, Martes, Miercoles") o como lista de números: igual que diasANumeros() de js/data-source.js.
 */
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

/** "07:30:00" -> 450 */
export function aMinutos(hora: string): number {
  const [h, m] = hora.split(":").map(Number);
  return h * 60 + m;
}

// ---------- Cercanía a la zona ----------

/** Distancia en metros de un punto a la zona (0 si está dentro). Poligonos pequeños: se usa un plano local. */
export function distanciaZonaM(lat: number, lng: number, zona: Poligono): number {
  const k = Math.cos((lat * Math.PI) / 180);
  const aXY = (c: number[]) => [(c[0] - lng) * 111_320 * k, (c[1] - lat) * 110_574]; // metros, con el punto en (0,0)
  const anillo = (zona[0] ?? []).map(aXY);
  if (anillo.length < 3) return Infinity;
  // ¿dentro? (rayo hacia la derecha)
  let dentro = false;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [xi, yi] = anillo[i], [xj, yj] = anillo[j];
    if ((yi > 0) !== (yj > 0) && 0 < ((xj - xi) * (0 - yi)) / (yj - yi) + xi) dentro = !dentro;
  }
  if (dentro) return 0;
  // fuera: distancia al borde más cercano
  let mejor = Infinity;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [x1, y1] = anillo[j], [x2, y2] = anillo[i];
    const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
    const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, (-x1 * dx - y1 * dy) / l2));
    mejor = Math.min(mejor, Math.hypot(x1 + t * dx, y1 + t * dy));
  }
  return mejor;
}

/** Rutas cuyo camión está AHORA cerca de la zona (ubicación reciente y a CERCA_METROS o menos de la zona). */
export function rutasCerca(ahora: Date, posiciones: Posicion[], zonas: Poligono[], radio = CERCA_METROS): Set<string> {
  const out = new Set<string>();
  for (const p of posiciones) {
    if (Date.parse(p.actualizado) < ahora.getTime() - RECIENTE_MIN * 60_000) continue;
    if (zonas.some((z) => distanciaZonaM(p.lat, p.lng, z) <= radio)) out.add(p.ruta_id);
  }
  return out;
}

// ---------- Cálculo de los avisos (sin internet: fácil de probar) ----------
// `avisados`: claves "tipo|ruta|HH:MM" de los avisos que ya se mandaron hoy.
// `cercanas`: rutas cuyo camión está cerca de la zona ahora mismo (ver rutasCerca).
const claveAviso = (tipo: string, ruta: string, turno: string) => tipo + "|" + ruta + "|" + turno;

/**
 * RETRASO: pasaron `tolerancia` minutos de la hora de inicio y el camión todavía no llegó cerca de la zona
 * (ni está cerca ahora, ni ya se avisó hoy que llegó).
 */
export function rutasRetrasadas(
  ahora: Date, horarios: Horario[], cercanas: Set<string>, avisados: Set<string>, tolerancia = TOLERANCIA_MIN,
): Retraso[] {
  const { dia, minutos } = horaLima(ahora);
  const out: Retraso[] = [];
  for (const h of horarios) {
    if (!diasANumeros(h.dias).includes(dia)) continue;
    const ini = aMinutos(h.hora_inicio), fin = aMinutos(h.hora_fin);
    // Solo entre (inicio + tolerancia) y el fin del turno, el mismo día
    if (minutos < ini + tolerancia) continue;
    if (fin > ini && minutos >= fin) continue;
    const turno = h.hora_inicio.slice(0, 5);
    if (avisados.has(claveAviso("retraso", h.ruta_id, turno))) continue;
    if (avisados.has(claveAviso("cerca", h.ruta_id, turno))) continue; // ya llegó hoy
    if (cercanas.has(h.ruta_id)) continue;                        // está llegando ahora
    out.push({ ruta_id: h.ruta_id, hora_inicio: turno, minutos: minutos - ini });
  }
  return out;
}

/**
 * ADELANTO: el camión ya está cerca de la zona y todavía faltan `tolerancia` minutos o más para la hora
 * de inicio (se vigila desde 2 horas antes). minutos = cuántos minutos antes de la hora llegó.
 */
export function rutasAdelantadas(
  ahora: Date, horarios: Horario[], cercanas: Set<string>, avisados: Set<string>, tolerancia = TOLERANCIA_MIN,
): Retraso[] {
  const { dia, minutos } = horaLima(ahora);
  const out: Retraso[] = [];
  for (const h of horarios) {
    if (!diasANumeros(h.dias).includes(dia)) continue;
    const ini = aMinutos(h.hora_inicio);
    // Solo entre (inicio - 2 h) y (inicio - tolerancia)
    if (minutos < ini - VENTANA_ADELANTO_MIN || minutos > ini - tolerancia) continue;
    const turno = h.hora_inicio.slice(0, 5);
    if (avisados.has(claveAviso("adelanto", h.ruta_id, turno))) continue;
    if (!cercanas.has(h.ruta_id)) continue;
    out.push({ ruta_id: h.ruta_id, hora_inicio: turno, minutos: ini - minutos });
  }
  return out;
}

/**
 * CERCA: el camión ya está cerca de la zona. Se avisa UNA vez por ruta y turno, a cualquier hora
 * (antes, durante o después del horario). El turno es el horario de hoy más cercano a la hora actual;
 * si la ruta no tiene horario hoy, se usa "00:00".
 */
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

/** Textos de la notificación. */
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

// ---------- Aviso "el camión llega a tu calle" ----------

type TramoOrden = { ruta_id: string; calle_id: string; orden: number };
type Suscrito = { endpoint: string; calle_id: string | null; ruta_id: string | null };
type AvanceFila = { ruta_id: string; tramo_id: string; estado: string; actualizado: string };
type AvisoCalle = { endpoint: string; ruta_id: string; calle_id: string; pasada: number; faltan: number };

/**
 * En qué tramo (número de orden de la ruta) está el camión hoy, por ruta: el tramo en verde
 * (el más reciente) o, si no hay, el último que terminó (negro). Sin avance de hoy no hay dato.
 */
export function ordenActual(avance: AvanceFila[], ordenDe: Map<string, number>, desde: Date): Map<string, number> {
  const out = new Map<string, number>();
  const porRuta = new Map<string, AvanceFila[]>();
  for (const f of avance) {
    if (Date.parse(f.actualizado) < desde.getTime() || !ordenDe.has(f.ruta_id + "|" + f.tramo_id)) continue;
    (porRuta.get(f.ruta_id) ?? porRuta.set(f.ruta_id, []).get(f.ruta_id)!).push(f);
  }
  for (const [ruta, filas] of porRuta) {
    const orden = (f: AvanceFila) => ordenDe.get(ruta + "|" + f.tramo_id)!;
    const verdes = filas.filter((f) => f.estado === "verde").sort((a, b) => Date.parse(b.actualizado) - Date.parse(a.actualizado));
    if (verdes.length) out.set(ruta, orden(verdes[0]));
    else {
      const negros = filas.filter((f) => f.estado === "negro");
      if (negros.length) out.set(ruta, Math.max(...negros.map(orden)));
    }
  }
  return out;
}

/**
 * Vecinos a los que hay que avisar ahora: su calle aparece en el recorrido y el camión está a `radio`
 * tramos o menos de llegar (o ya está en ella). Una calle puede aparecer varias veces en el recorrido:
 * los tramos cercanos (a menos de HUECO_PASADA) forman una "pasada"; se avisa una vez por pasada y día.
 * `avisados`: claves "endpoint|ruta|pasada" ya enviadas hoy. `actual`: tramo actual del camión por ruta.
 */
export function avisosPorCalle(
  actual: Map<string, number>, subs: Suscrito[], tramos: TramoOrden[], avisados: Set<string>, radio = RADIO_TRAMOS,
): AvisoCalle[] {
  const out: AvisoCalle[] = [];
  for (const [ruta, cur] of actual) {
    const porCalle = new Map<string, number[]>();
    for (const t of tramos) if (t.ruta_id === ruta) (porCalle.get(t.calle_id) ?? porCalle.set(t.calle_id, []).get(t.calle_id)!).push(t.orden);
    for (const s of subs) {
      if (!s.calle_id || (s.ruta_id && s.ruta_id !== ruta)) continue;
      const ordenes = (porCalle.get(s.calle_id) ?? []).sort((a, b) => a - b);
      // pasadas: grupos de tramos seguidos
      const pasadas: { primero: number; ultimo: number }[] = [];
      for (const o of ordenes) {
        const u = pasadas[pasadas.length - 1];
        if (u && o - u.ultimo <= HUECO_PASADA) u.ultimo = o; else pasadas.push({ primero: o, ultimo: o });
      }
      for (const p of pasadas) {
        if (cur < p.primero - radio || cur > p.ultimo) continue; // todavía lejos, o ya pasó
        if (avisados.has(s.endpoint + "|" + ruta + "|" + p.primero)) continue;
        out.push({ endpoint: s.endpoint, ruta_id: ruta, calle_id: s.calle_id, pasada: p.primero, faltan: Math.max(0, p.primero - cur) });
      }
    }
  }
  return out;
}

export function mensajeCalle(nombreCalle: string, faltan: number, prueba = false): Mensaje {
  return {
    titulo: `El camión llega a tu calle${prueba ? " (prueba)" : ""}`,
    cuerpo: faltan === 0
      ? `El camión está pasando por ${nombreCalle}. Saca tus residuos ahora.`
      : `El camión llegará pronto a ${nombreCalle} (faltan unos ${faltan} tramos). Ve sacando tus residuos.`,
    url: URL_PAGINA, tag: "calle-" + nombreCalle,
  };
}

// ---------- Envío de notificaciones ----------

type Suscripcion = { endpoint: string; p256dh: string; auth: string };

// deno-lint-ignore no-explicit-any
async function enviar(sb: any, rutaId: string | null, msg: Mensaje) {
  let q = sb.from("suscripciones_push").select("endpoint,p256dh,auth");
  if (rutaId) q = q.or(`ruta_id.is.null,ruta_id.eq."${rutaId.replace(/"/g, "")}"`);
  const { data, error } = await q;
  if (error) throw new Error("No se pudieron leer las suscripciones: " + error.message);
  return await mandar(sb, (data ?? []) as Suscripcion[], msg);
}

// deno-lint-ignore no-explicit-any
async function mandar(sb: any, subs: Suscripcion[], msg: Mensaje) {
  let enviados = 0, borrados = 0, fallidos = 0;
  const vencidos: string[] = [];
  const payload = JSON.stringify(msg);
  // De 20 en 20 para no saturar
  for (let i = 0; i < subs.length; i += 20) {
    const lote = subs.slice(i, i + 20);
    const res = await Promise.allSettled(lote.map((s) =>
      webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 3 * 3600, urgency: "high" })
    ));
    res.forEach((r, k) => {
      if (r.status === "fulfilled") enviados++;
      else {
        const code = (r.reason as { statusCode?: number })?.statusCode;
        if (code === 404 || code === 410) vencidos.push(lote[k].endpoint); // el vecino ya no tiene esa suscripción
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

// CORS: para que el botón de prueba de index.html (GitHub Pages) pueda llamar a la función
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

    // Aviso de prueba (protegido con CLAVE_PRUEBA)
    if (cuerpo.prueba === true) {
      const clave = Deno.env.get("CLAVE_PRUEBA");
      if (!clave || cuerpo.clave !== clave) return json({ error: "Clave de prueba incorrecta" }, 401);
      const tipo = cuerpo.tipo === "retraso" || cuerpo.tipo === "adelanto" || cuerpo.tipo === "cerca" ? cuerpo.tipo : null;
      if (cuerpo.tipo === "calle") {
        const r = await enviar(sb, null, mensajeCalle("tu calle", 3, true));
        return json({ prueba: true, tipo: "calle", ...r });
      }
      let msg: Mensaje = {
        titulo: "Camión En Ruta · prueba",
        cuerpo: "Si ves esto, los avisos funcionan.",
        url: URL_PAGINA, tag: "prueba",
      };
      if (tipo) {
        // Usa la primera ruta con horario (o "Ruta 1" a las 19:00 si no hay ninguno)
        const { data } = await sb.from("horarios").select("ruta_id,hora_inicio").order("hora_inicio").limit(1);
        const h = data?.[0] ?? { ruta_id: "Ruta 1", hora_inicio: "19:00" };
        msg = mensajeDe({ tipo, ruta_id: h.ruta_id, hora_inicio: String(h.hora_inicio).slice(0, 5), minutos: 20 }, true);
      }
      const r = await enviar(sb, null, msg);
      return json({ prueba: true, tipo: tipo ?? "general", ...r });
    }

    const ahora = new Date();
    const { fecha } = horaLima(ahora);
    const [h, p, a, z] = await Promise.all([
      sb.from("horarios").select("ruta_id,dias,hora_inicio,hora_fin"),
      sb.from("posicion_camion").select("ruta_id,lat,lng,actualizado"),
      sb.from("avisos_retraso").select("ruta_id,hora_inicio,tipo").eq("fecha", fecha),
      sb.from("zonas").select("geom"),
    ]);
    for (const r of [h, p, a, z]) if (r.error) throw new Error(r.error.message);
    const avisados = new Set((a.data ?? []).map((x) => claveAviso(x.tipo, x.ruta_id, String(x.hora_inicio).slice(0, 5))));
    const zonas = (z.data ?? []).map((x) => x.geom?.coordinates as Poligono).filter(Boolean);
    const cercanas = rutasCerca(ahora, p.data ?? [], zonas);
    const avisos: Aviso[] = [
      ...rutasRetrasadas(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "retraso" as const })),
      ...rutasAdelantadas(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "adelanto" as const })),
      ...rutasLlegando(ahora, h.data ?? [], cercanas, avisados).map((r) => ({ ...r, tipo: "cerca" as const })),
    ];

    const retrasos: unknown[] = [], adelantos: unknown[] = [], llegadas: unknown[] = [];
    for (const r of avisos) {
      // Primero se anota el aviso: si dos ejecuciones coinciden, solo una lo logra y no se manda doble.
      const ins = await sb.from("avisos_retraso").insert({ ruta_id: r.ruta_id, fecha, hora_inicio: r.hora_inicio, tipo: r.tipo });
      if (ins.error) continue;
      const envio = await enviar(sb, r.ruta_id, mensajeDe(r));
      await sb.from("avisos_retraso").update({ destinatarios: envio.enviados })
        .match({ ruta_id: r.ruta_id, fecha, hora_inicio: r.hora_inicio, tipo: r.tipo });
      (r.tipo === "adelanto" ? adelantos : r.tipo === "cerca" ? llegadas : retrasos).push({ ...r, ...envio });
    }

    // Avisos "el camión llega a tu calle" (solo se calculan si hay avance del camión hoy)
    const inicioDia = new Date(Date.parse(fecha + "T00:00:00Z") - LIMA_UTC_MIN * 60_000);
    const [rt, tr, av, ca, su, avv] = await Promise.all([
      sb.from("ruta_tramos").select("ruta_id,tramo_id,orden"),
      sb.from("tramos").select("id,calle_id"),
      sb.from("avance_tramos").select("ruta_id,tramo_id,estado,actualizado").gte("actualizado", inicioDia.toISOString()),
      sb.from("calles").select("id,nombre"),
      sb.from("suscripciones_push").select("endpoint,p256dh,auth,ruta_id,calle_id").not("calle_id", "is", null),
      sb.from("avisos_vecino").select("endpoint,ruta_id,pasada").eq("fecha", fecha),
    ]);
    for (const r of [rt, tr, av, ca, su, avv]) if (r.error) throw new Error(r.error.message);
    const calleDe = new Map((tr.data ?? []).map((t) => [t.id as string, t.calle_id as string]));
    const ordenDe = new Map((rt.data ?? []).map((x) => [x.ruta_id + "|" + x.tramo_id, x.orden as number]));
    const tramosOrden: TramoOrden[] = (rt.data ?? []).filter((x) => calleDe.has(x.tramo_id))
      .map((x) => ({ ruta_id: x.ruta_id, calle_id: calleDe.get(x.tramo_id)!, orden: x.orden }));
    // Solo rutas cuyo camión mandó ubicación hace poco (si no, el avance guardado puede estar viejo)
    const activas = new Set((p.data ?? []).filter((x) => Date.parse(x.actualizado) >= ahora.getTime() - RECIENTE_MIN * 60_000).map((x) => x.ruta_id));
    const actual = new Map([...ordenActual(av.data ?? [], ordenDe, inicioDia)].filter(([ruta]) => activas.has(ruta)));
    const yaAvisados = new Set((avv.data ?? []).map((x) => x.endpoint + "|" + x.ruta_id + "|" + x.pasada));
    const pendientes = avisosPorCalle(actual, su.data ?? [], tramosOrden, yaAvisados);
    const nombreCalle = new Map((ca.data ?? []).map((c) => [c.id as string, c.nombre as string]));
    const subDe = new Map((su.data ?? []).map((x) => [x.endpoint as string, x]));
    // Un mensaje por calle/ruta/pasada, para todos los vecinos que la eligieron
    const grupos = new Map<string, AvisoCalle[]>();
    for (const x of pendientes) {
      const k = x.calle_id + "|" + x.ruta_id + "|" + x.pasada;
      (grupos.get(k) ?? grupos.set(k, []).get(k)!).push(x);
    }
    const calles: unknown[] = [];
    for (const lista of grupos.values()) {
      const ok: Suscripcion[] = [];
      for (const x of lista) {
        // Se anota antes de mandar (si dos ejecuciones coinciden, solo una lo logra)
        const ins = await sb.from("avisos_vecino").insert({ endpoint: x.endpoint, ruta_id: x.ruta_id, fecha, pasada: x.pasada });
        if (!ins.error) ok.push(subDe.get(x.endpoint) as Suscripcion);
      }
      if (!ok.length) continue;
      const envio = await mandar(sb, ok, mensajeCalle(nombreCalle.get(lista[0].calle_id) ?? "tu calle", lista[0].faltan));
      calles.push({ calle: lista[0].calle_id, ruta: lista[0].ruta_id, faltan: lista[0].faltan, ...envio });
    }
    const tramoActual = Object.fromEntries(actual);
    return json({ hora_lima: horaLima(ahora), horarios: (h.data ?? []).length, retrasos, adelantos, llegadas, cerca: [...cercanas], calles, tramo_actual: tramoActual });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
