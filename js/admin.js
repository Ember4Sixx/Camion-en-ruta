/* ==========================================================
   Camión En Ruta · panel de administración (index.html)
   Entra con una cuenta de Supabase Auth que esté en la tabla "admins".
   Todo lo que cambia datos pasa por funciones admin_* de Supabase, que
   vuelven a comprobar que quien llama es administrador (es_admin()).
   ========================================================== */
(function () {
  "use strict";
  const cfg = window.APP_CONFIG || {};
  const $ = (s) => document.querySelector(s);
  const msg = (t, error) => { const m = $("#msg"); m.textContent = t || ""; m.className = error ? "error" : "ok"; };

  if (!cfg.supabase || !cfg.supabase.url || !cfg.supabase.anonKey) {
    msg("Falta configurar supabase.url y supabase.anonKey en js/config.js.", true);
    $("#login").hidden = true;
    return;
  }
  const sb = window.supabase.createClient(cfg.supabase.url, cfg.supabase.anonKey);
  const URL_FUNCION = cfg.supabase.url + "/functions/v1/avisar-retrasos";

  // ---------- utilidades ----------
  function el(tag, attrs) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "class") e.className = v;
      else if (k.slice(0, 2) === "on") e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
    }
    for (const c of Array.prototype.slice.call(arguments, 2).flat()) e.append(c instanceof Node ? c : document.createTextNode(c == null ? "" : String(c)));
    return e;
  }
  const fecha = (d) => (d ? new Date(d).toLocaleString("es-PE", { timeZone: "America/Lima" }) : "—");
  const hace = (d) => {
    if (!d) return "nunca";
    const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
    if (s < 90) return "hace " + s + " s";
    if (s < 5400) return "hace " + Math.round(s / 60) + " min";
    if (s < 129600) return "hace " + Math.round(s / 3600) + " h";
    return "hace " + Math.round(s / 86400) + " días";
  };
  const limpio = (t) => (t || "").split(" · ").join(" · ");
  async function rpc(nombre, datos) {
    const { data, error } = await sb.rpc(nombre, datos || {});
    if (error) throw new Error(error.message);
    return data;
  }
  async function conMensaje(fn, ok) {
    try { const r = await fn(); if (ok) msg(ok); return r; } catch (e) { msg(e.message, true); }
  }

  // ---------- sesión ----------
  async function entrar() {
    const esAdmin = await sb.rpc("es_admin");
    if (esAdmin.error || esAdmin.data !== true) {
      await sb.auth.signOut();
      mostrar(false);
      return msg("Esta cuenta no es de administrador. Pide que la agreguen a la tabla admins.", true);
    }
    msg("");
    mostrar(true);
    abrir(pestanaActual);
    iniciarMapa();
  }
  function mostrar(conSesion) {
    $("#login").hidden = conSesion;
    $("#panel").hidden = !conSesion;
  }
  $("#login").addEventListener("submit", async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.signInWithPassword({ email: $("#email").value, password: $("#password").value });
    if (error) return msg("No se pudo entrar: " + error.message, true);
    entrar();
  });
  $("#b-salir").addEventListener("click", async () => { await sb.auth.signOut(); mostrar(false); msg(""); });

  // ---------- pestañas ----------
  let pestanaActual = "resumen";
  const vistas = { resumen, avisos, vecinos, conductores, avance };
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => abrir(b.dataset.tab)));
  function abrir(nombre) {
    pestanaActual = nombre;
    document.querySelectorAll("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === nombre)));
    const v = $("#vista");
    v.replaceChildren(el("p", { class: "muted" }, "Cargando…"));
    vistas[nombre](v);
  }

  // ---------- 1. Resumen y estado del servicio ----------
  const NIVELES = {
    normal: ["Todo normal", "ok"],
    sospecha: ["Sospecha: el camión no llega todavía", "aviso"],
    sin_servicio: ["SIN SERVICIO: los vecinos ven el aviso", "mal"]
  };
  const MOTIVOS = { manual: "activado a mano", lejos: "el camión está lejos de la zona", quieto: "el camión lleva más de 20 min sin moverse", pausado: "el envío de ubicación está pausado", no_llega: "no entró a la zona pasados 30 min", sin_senal: "no llega señal del teléfono" };

  async function resumen(v) {
    const d = await conMensaje(() => rpc("admin_estado"));
    if (!d) return;
    const ruta = (d.servicio && d.servicio.ruta_id) || (d.estado && d.estado.ruta);
    const [nombre, clase] = NIVELES[d.estado.nivel] || NIVELES.normal;
    const pos = d.posicion;
    const cambiar = (manual, dummy, ok) => async () => { await conMensaje(() => rpc("admin_set_servicio", { p_ruta: ruta, p_manual: manual, p_dummy: dummy }), ok); resumen(v); };
    const man = !!(d.servicio && d.servicio.sin_servicio_manual), dum = !!(d.servicio && d.servicio.dummy_activo);
    const gp = !!(d.servicio && d.servicio.gps_pausado);
    const pausa = (valor) => async () => {
      if (valor && !confirm("¿Pausar el envío de ubicación? El GPS del celular del conductor se apaga, se borra la última ubicación guardada y su sesión sigue iniciada.")) return;
      await conMensaje(() => rpc("admin_set_gps_pausado", { p_pausado: valor }), valor ? "Envío de ubicación pausado." : "Envío de ubicación reanudado.");
      resumen(v);
    };

    v.replaceChildren(
      el("section", { class: "card caja" },
        el("h2", null, "Estado del servicio"),
        el("p", { class: "estado " + clase }, nombre),
        d.estado.motivo ? el("p", { class: "muted" }, "Motivo: " + (MOTIVOS[d.estado.motivo] || d.estado.motivo) + (d.estado.dist_m != null ? " · a " + d.estado.dist_m + " m de la zona" : "")) : null,
        el("p", { class: "muted" }, pos ? "Última ubicación del camión: " + hace(pos.actualizado) + " (" + pos.lat.toFixed(5) + ", " + pos.lng.toFixed(5) + ")" : "Todavía no llegó ninguna ubicación del camión.")
      ),
      el("section", { class: "card caja" },
        el("h2", null, "Conductor de reemplazo"),
        el("p", { class: "muted" }, "Si hoy maneja alguien que no tiene la aplicación, actívalo: los vecinos verán el aviso que tapa el mapa y recibirán la hora a la que bajar su basura. Siempre gana sobre la detección automática."),
        el("div", { class: "fila" },
          el("button", { class: man ? "btn btn-ghost" : "btn btn-primary", type: "button", onclick: cambiar(!man, null, man ? "Aviso desactivado." : "Aviso activado: los vecinos ya lo ven.") },
            man ? "Desactivar aviso de reemplazo" : "Activar aviso de reemplazo"),
          el("span", { class: "etiqueta " + (man ? "mal" : "ok") }, man ? "ACTIVO" : "apagado")
        ),
        el("h3", null, "Camión estimado (dummy)"),
        el("p", { class: "muted" }, "Mientras hay aviso de sin servicio, dibuja un camión que sigue la ruta según los horarios habituales (no es su ubicación real) para que los vecinos tengan una idea. Con el aviso activo, el mapa deja de taparse."),
        el("div", { class: "fila" },
          el("button", { class: dum ? "btn btn-ghost" : "btn btn-primary", type: "button", onclick: cambiar(null, !dum, dum ? "Camión estimado desactivado." : "Camión estimado activado.") },
            dum ? "Desactivar camión estimado" : "Activar camión estimado"),
          el("span", { class: "etiqueta " + (dum ? "aviso" : "ok") }, dum ? "ACTIVO" : "apagado")
        )
      ),
      el("section", { class: "card caja" },
        el("h2", null, "Privacidad del conductor"),
        el("p", { class: "muted" }, "Pausa el envío de ubicación sin cerrar la sesión ni tocar la app: el GPS del celular se apaga y se borra la última ubicación guardada. Al reanudar, vuelve solo. Si la pausa se activa dentro del horario, los vecinos ven “sin servicio”. Necesita la app del conductor actualizada (conductor/pausa.js)."),
        el("div", { class: "fila" },
          el("button", { class: gp ? "btn btn-primary" : "btn btn-ghost", type: "button", onclick: pausa(!gp) }, gp ? "Reanudar envío de ubicación" : "Pausar envío de ubicación"),
          el("span", { class: "etiqueta " + (gp ? "mal" : "ok") }, gp ? "PAUSADO" : "enviando con normalidad")
        )
      ),
      el("section", { class: "card caja" },
        el("h2", null, "Hoy"),
        el("p", { class: "muted" }, d.vecinos + " vecinos con avisos activados · " + d.avance + " cuadras con avance registrado."),
        d.avisos_hoy.length
          ? tabla(["Aviso", "Turno", "Enviado", "Recibieron"], d.avisos_hoy.map((a) => [a.tipo, String(a.hora_inicio).slice(0, 5), fecha(a.enviado), a.destinatarios]))
          : el("p", { class: "muted" }, "Hoy todavía no se mandó ningún aviso automático.")
      )
    );
  }

  function tabla(cabecera, filas) {
    return el("div", { class: "tabla" },
      el("table", null,
        el("thead", null, el("tr", null, cabecera.map((c) => el("th", { scope: "col" }, c)))),
        el("tbody", null, filas.map((f) => el("tr", null, f.map((c) => el("td", null, c)))))));
  }

  // ---------- 2. Avisos ----------
  const TIPOS = [
    ["sin_servicio", "Hoy no hay seguimiento", "Cada vecino recibe la hora a la que suele pasar el camión por su cuadra."],
    ["retraso", "Camión retrasado", "Aviso de retraso."],
    ["adelanto", "Camión adelantado", "Aviso de que llegó antes de su hora."],
    ["cerca", "Camión cerca", "El camión está llegando a la zona."],
    ["calle", "Llegando a tu cuadra", "El camión está por llegar a tu cuadra."]
  ];

  async function enviarAviso(cuerpo) {
    const { data } = await sb.auth.getSession();
    const token = data.session && data.session.access_token;
    if (!token) throw new Error("Tu sesión venció: vuelve a entrar.");
    const r = await fetch(URL_FUNCION, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: cfg.supabase.anonKey, Authorization: "Bearer " + token },
      body: JSON.stringify(Object.assign({ prueba: true }, cuerpo))
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "La función respondió " + r.status);
    return j;
  }

  function avisos(v) {
    const estado = el("p", { class: "muted", role: "status" });
    const mandar = async (cuerpo, pregunta) => {
      if (!confirm(pregunta + "\n\nLlegará a los celulares que activaron los avisos. ¿Enviar?")) return;
      estado.textContent = "Enviando…";
      try {
        const j = await enviarAviso(cuerpo);
        estado.textContent = "Listo: " + (j.enviados || 0) + " enviados de " + (j.suscritos || 0) + (j.fallidos ? " (" + j.fallidos + " fallaron)" : "") + ".";
      } catch (e) { estado.textContent = ""; msg(e.message, true); }
    };
    const titulo = el("input", { type: "text", maxlength: "80", placeholder: "Título" });
    const texto = el("textarea", { rows: "3", maxlength: "240", placeholder: "Mensaje para todos los vecinos" });
    v.replaceChildren(
      el("section", { class: "card caja" },
        el("h2", null, "Avisos automáticos, a mano"),
        el("p", { class: "muted" }, "Se mandan ahora mismo, sin esperar a que se cumpla la condición. No bloquean los avisos automáticos de hoy."),
        el("div", { class: "rejilla" }, TIPOS.map(([tipo, nombre, ayuda]) =>
          el("button", { class: "btn btn-ghost bloque", type: "button", onclick: () => mandar({ tipo }, "Enviar: " + nombre) },
            el("strong", null, nombre), el("small", null, ayuda))))
      ),
      el("section", { class: "card caja" },
        el("h2", null, "Aviso personalizado"),
        el("label", null, "Título", titulo),
        el("label", null, "Mensaje", texto),
        el("button", { class: "btn btn-primary", type: "button", onclick: () => {
          if (!titulo.value.trim() || !texto.value.trim()) return msg("Escribe título y mensaje.", true);
          mandar({ tipo: "personalizado", titulo: titulo.value.trim(), cuerpo: texto.value.trim() }, "Enviar: " + titulo.value.trim());
        } }, "Enviar a todos")
      ),
      estado
    );
  }

  // ---------- 3. Vecinos ----------
  function aparato(servicio) {
    if (!servicio) return "?";
    if (/apple/.test(servicio)) return "iPhone";
    if (/fcm|google/.test(servicio)) return "Android / Chrome";
    if (/mozilla/.test(servicio)) return "Firefox";
    if (/windows|notify/.test(servicio)) return "Edge / Windows";
    return servicio;
  }
  async function vecinos(v) {
    const lista = await conMensaje(() => rpc("admin_vecinos"));
    if (!lista) return;
    const porTramo = {};
    lista.forEach((x) => { const k = x.tramo || x.calle || "Sin cuadra"; porTramo[k] = (porTramo[k] || 0) + 1; });
    v.replaceChildren(
      el("section", { class: "card caja" },
        el("h2", null, lista.length + " vecinos registrados"),
        el("p", { class: "muted" }, "No guardamos nombres ni números: solo el celular (anónimo) y la cuadra elegida."),
        Object.keys(porTramo).length ? el("p", { class: "muted" }, Object.entries(porTramo).sort((a, b) => b[1] - a[1]).map(([k, n]) => k + ": " + n).join(" · ")) : null,
        lista.length ? tabla(["Cuadra", "Aparato", "Registrado", "Último aviso", ""], lista.map((x) => [
          limpio(x.tramo || x.calle || "(sin cuadra)"), aparato(x.servicio), fecha(x.creado), x.ultimo_envio ? hace(x.ultimo_envio) : "nunca",
          el("button", { class: "btn btn-ghost chico", type: "button", onclick: async () => {
            if (!confirm("¿Quitar este celular? Dejará de recibir avisos hasta que vuelva a activarlos.")) return;
            await conMensaje(() => rpc("admin_borrar_vecino", { p_endpoint: x.endpoint }), "Celular quitado.");
            vecinos(v);
          } }, "Quitar")
        ])) : el("p", { class: "muted" }, "Todavía no hay vecinos registrados.")
      )
    );
  }

  // ---------- 4. Conductores: sesiones iniciadas de la cuenta de conductor ----------
  async function conductores(v) {
    const d = await conMensaje(() => rpc("admin_conductores"));
    if (!d) return;
    const lista = d.sesiones || [];
    v.replaceChildren(el("section", { class: "card caja" },
      el("h2", null, "Sesiones iniciadas"),
      el("p", { class: "muted" }, "Que una cuenta tenga la sesión iniciada NO significa que haya un conductor en ruta: el celular puede estar guardado o apagado. Una sesión figura como Conductor solo si es un celular y en este momento llega la ubicación GPS del camión; si no, figura como Administrador."),
      el("p", { class: d.gps_activo ? "estado ok" : "muted" }, d.gps_activo
        ? "GPS recibido " + hace(d.posicion.actualizado) + ": hay un conductor enviando ubicación."
        : (d.posicion ? "Sin ubicación en este momento (la última llegó " + hace(d.posicion.actualizado) + ")." : "Todavía no llegó ninguna ubicación del camión.")),
      lista.length
        ? tabla(["Cuenta", "Aparato", "Rol ahora", "Entró", "Última actividad", ""], lista.map((u) => [u.email, u.aparato, el("strong", null, u.rol), fecha(u.creado), hace(u.actividad),
            el("button", { class: "btn btn-ghost chico", type: "button", onclick: async () => {
              if (!confirm("¿Cerrar esta sesión? Si es el celular del conductor, tendrá que volver a iniciar sesión. Si es la de esta computadora, se cerrará tu panel.")) return;
              await conMensaje(() => rpc("admin_cerrar_dispositivo", { p_id: u.id }), "Sesión cerrada.");
              conductores(v);
            } }, "Cerrar sesión")]))
        : el("p", { class: "muted" }, "No hay sesiones iniciadas.")));
  }

  // ---------- 5. Avance de tramos ----------
  async function avance(v) {
    const d = await conMensaje(() => rpc("admin_avance"));
    if (!d) return;
    const sel = el("select", null, d.tramos.map((t) => el("option", { value: t.id, "data-ruta": t.ruta_id }, t.orden + ". " + limpio(t.nombre))));
    const est = el("select", null, el("option", { value: "negro" }, "Negro · ya pasó"), el("option", { value: "gris" }, "Gris · aún no pasa"));
    const marcar = async (ruta, tramo, estado, ok) => { await conMensaje(() => rpc("admin_marcar_tramo", { p_ruta: ruta, p_tramo: tramo, p_estado: estado }), ok); avance(v); };
    v.replaceChildren(
      el("section", { class: "card caja" },
        el("h2", null, "Marcar una cuadra a mano"),
        el("p", { class: "muted" }, "Útil si el GPS falló. Solo se puede dejar en negro (ya pasó) o gris. El verde lo pone el GPS del camión."),
        el("label", null, "Cuadra", sel), el("label", null, "Estado", est),
        el("button", { class: "btn btn-primary", type: "button", onclick: () => marcar(sel.selectedOptions[0].dataset.ruta, sel.value, est.value, "Cuadra marcada.") }, "Aplicar")
      ),
      el("section", { class: "card caja" },
        el("h2", null, d.avance.length + " cuadras con avance"),
        el("div", { class: "fila" }, el("button", { class: "btn btn-ghost", type: "button", onclick: async () => {
          if (!confirm("¿Limpiar TODO el avance? El mapa vuelve a gris y el seguimiento de hoy empieza de cero.")) return;
          const n = await conMensaje(() => rpc("admin_limpiar_avance", {}));
          if (n != null) msg("Avance limpiado (" + n + " cuadras).");
          avance(v);
        } }, "Limpiar todo el avance")),
        d.avance.length ? tabla(["Cuadra", "Estado", "Actualizado", ""], d.avance.map((a) => [
          limpio(a.nombre || a.tramo_id), a.estado, hace(a.actualizado),
          a.estado === "gris" ? "" : el("button", { class: "btn btn-ghost chico", type: "button", onclick: () => marcar(a.ruta_id, a.tramo_id, "gris", "Cuadra en gris.") }, "Pasar a gris")
        ])) : el("p", { class: "muted" }, "No hay avance registrado.")
      )
    );
  }

  // ---------- Mapa en vivo y explicación del algoritmo ----------
  let mapaListo = false;
  async function iniciarMapa() {
    if (mapaListo) return;
    if (typeof AppMap === "undefined" || typeof AppData === "undefined") { $("#mapa-estado").textContent = "No se cargó el código del mapa (js/map.js)."; return; }
    mapaListo = true;
    try {
      AppMap.iniciar();
      const [calles, e] = await Promise.all([AppData.calles(), AppData.estados()]);
      AppMap.pintarZona(await AppData.zona());
      AppMap.pintarCalles(calles, e.estados || {}, e.progreso);
      const refrescar = async () => {
        try {
          const n = await AppData.estados();
          AppMap.actualizarEstados(n.estados || {}, n.progreso);
          AppMap.mostrarCamion(await AppData.camion());
        } catch (x) { /* se reintenta en el próximo ciclo */ }
      };
      refrescar();
      setInterval(refrescar, 10000);
      if (AppData.suscribir) AppData.suscribir(refrescar);
    } catch (x) { mapaListo = false; $("#mapa-estado").textContent = "No se pudo cargar el mapa: " + x.message; }
  }

  const corto = (n) => limpio(n).split(" · ").slice(-1)[0];
  async function cargarAlgoritmo() {
    const cuerpo = $("#algoritmo-cuerpo");
    let d;
    try { d = await rpc("admin_algoritmo"); } catch (e) { cuerpo.replaceChildren(el("p", { class: "error" }, e.message)); return; }
    cuerpo.replaceChildren(
      el("ul", { class: "muted" },
        el("li", null, "El teléfono del camión manda su GPS cada 5 s; cada cuadra se divide en puntos de control cada 8 m y, al pasar cerca, se marcan como recorridos (verde mientras pasa, negro al terminar)."),
        el("li", null, "Hora típica de una cuadra = mediana de la hora a la que el camión entró en ella los días registrados. Hoy hay " + d.dias + " día(s) de datos: con pocos días la hora es poco fiable."),
        el("li", null, "Aviso al vecino: se manda si es muy probable (70 % o más) que el camión llegue a SU cuadra en las próximas 3 cuadras, según los recorridos aprendidos (columna “Sigue”)."),
        el("li", null, "Sin servicio: camión a más de 800 m de la zona pasados 15 min de la hora de inicio (o a más de 8 km), quieto 20 min, o interruptor manual. El camión estimado recorre las cuadras según su hora típica.")
      ),
      el("p", { class: "muted" }, d.ruta + " · " + d.cuadras.length + " cuadras en orden de recorrido. Toca una fila para verla en el mapa."),
      el("div", { class: "tabla alta" }, el("table", null,
        el("thead", null, el("tr", null, ["N.º", "Cuadra", "Hora típica", "Días", "Sigue"].map((c) => el("th", { scope: "col" }, c)))),
        el("tbody", null, d.cuadras.map((c) => el("tr", { class: "fila-clic", tabindex: "0", onclick: () => { if (window.AppMap && AppMap.enfocarCalle) AppMap.enfocarCalle(c.id); } },
          el("td", null, c.orden), el("td", null, limpio(c.nombre)), el("td", null, c.hora || "—"), el("td", null, c.dias),
          el("td", null, c.siguientes.length ? c.siguientes.map((s) => corto(s.nombre) + " (" + Math.round(s.p * 100) + " %)").join(" · ") : "—")))))));
  }
  $("#algoritmo").addEventListener("toggle", (e) => { if (e.target.open) cargarAlgoritmo(); });

  sb.auth.getSession().then(({ data }) => { if (data.session) entrar(); else mostrar(false); });
})();
