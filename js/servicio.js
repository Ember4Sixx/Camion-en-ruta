/* ==========================================================
   Camión En Ruta · estado del servicio (vecinos.html)
   Carga ANTES de main.js. Cada 30 s pregunta a Supabase (estado_servicio):
     · sin_servicio -> franja roja arriba de TODA la página + tapa el mapa y la lista de calles
                       con el aviso y la hora a la que bajar la basura según el tramo del vecino.
                       Si el administrador activó el camión estimado (dummy), el mapa NO se tapa:
                       se dibuja un camión que sigue la ruta según los horarios habituales.
     · sospecha     -> franja amarilla arriba, sin tapar el mapa.
   ========================================================== */
(function () {
  "use strict";
  const cfg = window.APP_CONFIG || {};
  const sb = cfg.supabase || {};
  // Vista "solo mapa" (la usa el panel de administración dentro de un marco)
  if (/[?&]solomapa=1/.test(location.search)) {
    const st = document.createElement("style");
    st.textContent = ".site-header,.hero,.site-footer,.skip-link,main>section:not(#mapa){display:none!important}#mapa{padding:.5rem 0}#mapa h2{display:none}";
    document.head.append(st);
  }
  if (!sb.url || typeof AppData === "undefined") return;

  const H = { apikey: sb.anonKey, Authorization: "Bearer " + sb.anonKey, "Content-Type": "application/json" };
  async function rpc(nombre, datos) {
    const r = await fetch(sb.url + "/rest/v1/rpc/" + nombre, { method: "POST", headers: H, body: JSON.stringify(datos || {}) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }

  let est = null;          // último estado_servicio
  let dummyOn = false;     // ¿se muestra el camión estimado?
  let horas = {};          // tramo -> "HH:MM" habitual
  let franja = null, cubierta = null;

  // ---------- estilos ----------
  const css = document.createElement("style");
  css.textContent =
    ".srv-franja{position:sticky;top:0;z-index:2000;padding:.7rem 1rem;text-align:center;font-weight:600;line-height:1.35}" +
    ".srv-franja small{display:block;font-weight:400;opacity:.9}" +
    ".srv-franja.sospecha{background:#fff3cd;color:#5c4400}" +
    ".srv-franja.sin{background:#8a1c1c;color:#fff}" +
    ".srv-franja.dummy{background:#7a4b00;color:#fff}" +
    ".srv-franja a{color:inherit;text-decoration:underline}" +
    ".map-layout.srv-tapado{position:relative;min-height:340px}" +
    ".srv-cubierta{position:absolute;inset:0;z-index:1500;background:#1a1a1a;color:#fff;display:grid;place-content:center;gap:.8rem;padding:1.5rem;text-align:center;border-radius:12px}" +
    ".srv-cubierta h3{margin:0;font-size:1.5rem;color:#fff}" +
    ".srv-cubierta p{margin:0;max-width:34rem;margin-inline:auto}" +
    ".srv-cubierta .srv-hora{font-size:1.15rem;font-weight:700;background:#fff;color:#1a1a1a;border-radius:10px;padding:.7rem 1rem}" +
    ".srv-cubierta a{color:#ffd54f}";
  document.head.append(css);

  // ---------- camión estimado (dummy) ----------
  const origEstados = AppData.estados.bind(AppData);
  const origCamion = AppData.camion ? AppData.camion.bind(AppData) : null;
  let cache = null, cacheT = 0;

  function rumbo(a, b) {
    const r = Math.PI / 180, dl = (b[0] - a[0]) * r, l1 = a[1] * r, l2 = b[1] * r;
    const y = Math.sin(dl) * Math.cos(l2), x = Math.cos(l1) * Math.sin(l2) - Math.sin(l1) * Math.cos(l2) * Math.cos(dl);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
  }
  function puntoEn(coords, f) {
    const k = Math.cos(coords[0][1] * Math.PI / 180), largos = [];
    let total = 0;
    for (let i = 0; i < coords.length - 1; i++) {
      const l = Math.hypot((coords[i + 1][0] - coords[i][0]) * k, coords[i + 1][1] - coords[i][1]);
      largos.push(l); total += l;
    }
    let d = Math.max(0, Math.min(1, f)) * total;
    for (let i = 0; i < largos.length; i++) {
      if (d <= largos[i] || i === largos.length - 1) {
        const t = largos[i] ? Math.min(1, d / largos[i]) : 0, a = coords[i], b = coords[i + 1];
        return { lng: a[0] + (b[0] - a[0]) * t, lat: a[1] + (b[1] - a[1]) * t, rumbo: rumbo(a, b) };
      }
      d -= largos[i];
    }
    return null;
  }

  async function estimado() {
    if (cache && Date.now() - cacheT < 8000) return cache;
    const [calles, c] = await Promise.all([AppData.calles(), rpc("camion_estimado", {})]);
    const estados = {}, progreso = {};
    const geom = {};
    calles.features.forEach((f) => {
      estados[f.properties.id] = "gris";
      geom[f.properties.id] = f.geometry.type === "MultiLineString" ? f.geometry.coordinates[0] : f.geometry.coordinates;
    });
    let camion = null;
    if (c) {
      (c.proximos || []).forEach((id) => { if (id in estados) estados[id] = "amarillo"; });
      (c.hechos || []).forEach((id) => { if (id in estados) estados[id] = "negro"; });
      if (c.tramo && c.tramo in estados) {
        estados[c.tramo] = "verde";
        progreso[c.tramo] = { f: c.f || 0, desde: "inicio", directo: true };
        camion = puntoEn(geom[c.tramo], c.f || 0);
      }
    }
    cache = { estados, actualizado: new Date().toISOString(), origen: "horario", progreso, camion };
    cacheT = Date.now();
    return cache;
  }

  try {
    AppData.estados = async function () {
      if (!dummyOn) return origEstados();
      try { const e = await estimado(); return { estados: e.estados, actualizado: e.actualizado, origen: e.origen, progreso: e.progreso }; }
      catch (err) { return origEstados(); }
    };
    if (origCamion) {
      AppData.camion = async function () {
        if (!dummyOn) return origCamion();
        try { return (await estimado()).camion; } catch (err) { return null; }
      };
    }
  } catch (err) { console.warn("No se pudo preparar el camión estimado", err); }

  // ---------- aviso en pantalla ----------
  function tramoDelVecino() { try { return localStorage.getItem("tramoAvisos") || ""; } catch (e) { return ""; } }

  async function nombreTramo(id) {
    try {
      const c = await AppData.calles();
      const f = c.features.find((x) => x.properties.id === id);
      return f ? f.properties.nombre : "";
    } catch (e) { return ""; }
  }

  async function lineaHora() {
    const id = tramoDelVecino();
    if (id && horas[id]) {
      const n = (await nombreTramo(id)).split(" · ");
      const lugar = n.length > 1 ? n[0] + " (" + n.slice(1).join(", ") + ")" : n[0];
      return "Por " + lugar + " el camión suele pasar hacia las " + horas[id] + ". Saca tu basura un poco antes.";
    }
    const todas = Object.values(horas).sort();
    if (todas.length && !id) {
      return "El camión suele pasar entre las " + todas[0] + " y las " + todas[todas.length - 1] + ", según tu cuadra. Elige tu calle y tu cuadra en “Avísame” para ver tu hora.";
    }
    return est && est.hora_inicio ? "El camión suele empezar a las " + est.hora_inicio + ". Saca tu basura un poco antes." : "";
  }

  const MOTIVO = {
    manual: "Hoy maneja un conductor de reemplazo que no tiene la aplicación, así que no podemos mostrar dónde está el camión.",
    lejos: "Hoy el camión no está en la zona o lo maneja un reemplazo sin la aplicación, así que no podemos mostrar dónde está.",
    quieto: "El camión lleva un buen rato sin moverse y no podemos seguirlo hoy.",
    pausado: "El seguimiento del camión está pausado por ahora, así que no podemos mostrar dónde está."
  };

  function quitar() {
    if (franja) { franja.remove(); franja = null; }
    if (cubierta) { cubierta.remove(); cubierta = null; }
    const ml = document.querySelector("#mapa .map-layout");
    if (ml) ml.classList.remove("srv-tapado");
  }

  async function pintar() {
    quitar();
    if (!est || est.nivel === "normal") return;
    const hora = await lineaHora();
    franja = document.createElement("div");
    franja.className = "srv-franja";
    franja.setAttribute("role", "alert");

    if (est.nivel === "sospecha") {
      franja.classList.add("sospecha");
      franja.textContent = est.motivo === "sin_senal"
        ? "Todavía no recibimos la ubicación del camión. Puede venir con retraso: sigue atento."
        : "El camión aún no llega a la zona. Puede venir con retraso: sigue atento.";
      document.body.prepend(franja);
      return;
    }

    // sin_servicio
    franja.classList.add(dummyOn ? "dummy" : "sin");
    franja.append(document.createTextNode(dummyOn
      ? "Hoy no hay seguimiento en vivo. El camión del mapa es una estimación de su recorrido habitual, no su ubicación real."
      : "Hoy no hay seguimiento del camión."));
    if (hora) { const s = document.createElement("small"); s.textContent = hora; franja.append(s); }
    document.body.prepend(franja);

    const ml = document.querySelector("#mapa .map-layout");
    if (ml && !dummyOn) {
      ml.classList.add("srv-tapado");
      cubierta = document.createElement("div");
      cubierta.className = "srv-cubierta";
      cubierta.setAttribute("role", "region");
      cubierta.setAttribute("aria-label", "Hoy no hay seguimiento del camión");
      const t = document.createElement("h3"); t.textContent = "Hoy no hay seguimiento del camión";
      const p = document.createElement("p"); p.textContent = MOTIVO[est.motivo] || MOTIVO.manual;
      cubierta.append(t, p);
      if (hora) { const h = document.createElement("p"); h.className = "srv-hora"; h.textContent = hora; cubierta.append(h); }
      const a = document.createElement("p");
      a.innerHTML = '<a href="#avisos">Activa los avisos</a> para recibir la hora de tu cuadra en el celular.';
      cubierta.append(a);
      ml.append(cubierta);
    }
  }

  async function revisar() {
    try {
      est = await rpc("estado_servicio", {});
      dummyOn = !!(est && est.dummy && est.nivel !== "normal");
      if (est && est.nivel === "sin_servicio") { try { horas = (await rpc("horas_tipicas_tramos", {})) || {}; } catch (e) { /* sin horas */ } }
      cache = null;
      await pintar();
    } catch (e) { console.warn("No se pudo leer el estado del servicio", e); }
  }

  // La lista "Estado por calle" (main.js) cuenta "N tramos": aquí se muestra como "N cuadras"
  const lista = document.getElementById("lista-calles");
  if (lista) {
    const cambiar = () => lista.querySelectorAll(".street-count").forEach((e) => {
      if (/tramo/.test(e.textContent)) e.textContent = e.textContent.replace("tramos", "cuadras").replace("tramo", "cuadra");
    });
    new MutationObserver(cambiar).observe(lista, { childList: true, subtree: true });
    cambiar();
  }

  revisar();
  setInterval(revisar, 30000);
})();
