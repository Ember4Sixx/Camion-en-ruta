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
    try { const r = await fn(); if (ok) msg(ok); return r; } catch (e) {
      msg(e.message, true);
      const v = $("#vista");                 // si la pestaña sigue en "Cargando…", mostrar el error ahí
      if (v && v.textContent.trim() === "Cargando…") fallo(v, e);
    }
  }

  // ---------- sesión ----------
  async function entrar() {
    const esAdmin = await sb.rpc("es_admin");
    if (esAdmin.error || esAdmin.data !== true) {
      await sb.auth.signOut({ scope: "local" });
      mostrar(false);
      return msg("Esta cuenta no es de administrador. Pide que la agreguen a la tabla admins.", true);
    }
    msg("");
    mostrar(true);
    abrir(pestanaActual);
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
  $("#b-salir").addEventListener("click", async () => { clearInterval(mapaTimer); await sb.auth.signOut({ scope: "local" }); mostrar(false); msg(""); });

  // ---------- pestañas ----------
  let pestanaActual = "resumen";
  const vistas = { resumen, avisos, vecinos, conductores, avance, mapa };
  document.querySelectorAll("[data-tab]").forEach((b) => b.addEventListener("click", () => abrir(b.dataset.tab)));
  function abrir(nombre) {
    pestanaActual = nombre;
    $("#mapa-admin").hidden = nombre !== "mapa";
    document.querySelectorAll("[data-tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === nombre)));
    const v = $("#vista");
    v.replaceChildren(el("p", { class: "muted" }, "Cargando…"));
    let r;
    try { r = vistas[nombre](v); } catch (e) { return fallo(v, e); }
    if (r && r.catch) r.catch((e) => fallo(v, e));
  }
  function fallo(v, e) {
    console.error(e);
    v.replaceChildren(el("section", { class: "card caja" },
      el("p", { class: "error" }, "No se pudo cargar esta pestaña: " + (e && e.message ? e.message : e)),
      el("p", { class: "muted" }, "Prueba recargar la página con Ctrl + F5. Si sigue igual, copia este mensaje y envíalo.")));
  }

  // ---------- 1. Resumen y estado del servicio ----------
  const NIVELES = {
    normal: ["Todo normal", "ok"],
    sospecha: ["Sospecha: el camión no llega todavía", "aviso"],
    sin_servicio: ["SIN SERVICIO: los vecinos ven el aviso", "mal"]
  };
  const MOTIVOS = { manual: "activado a mano", lejos: "el camión está lejos de la zona", quieto: "el camión lleva más de 20 min sin moverse", no_llega: "no entró a la zona pasados 30 min", sin_senal: "no llega señal del teléfono" };

  async function resumen(v) {
    const d = await conMensaje(() => rpc("admin_estado"));
    if (!d) return;
    const ruta = (d.servicio && d.servicio.ruta_id) || (d.estado && d.estado.ruta);
    const [nombre, clase] = NIVELES[d.estado.nivel] || NIVELES.normal;
    const pos = d.posicion;
    const cambiar = (manual, dummy, ok) => async () => { await conMensaje(() => rpc("admin_set_servicio", { p_ruta: ruta, p_manual: manual, p_dummy: dummy }), ok); resumen(v); };
    const man = !!(d.servicio && d.servicio.sin_servicio_manual), dum = !!(d.servicio && d.servicio.dummy_activo);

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

  // ---------- 4. Conductores (celulares con sesión de la cuenta de conductor) ----------
  async function conductores(v) {
    const d = await conMensaje(() => rpc("admin_conductores"));
    if (!d) return;
    const lista = d.sesiones || [];
    const enviando = lista.filter((u) => u.rol === "Conductor").length;
    v.replaceChildren(el("section", { class: "card caja" },
      el("h2", null, "Sesiones iniciadas"),
      el("p", { class: d.gps_activo ? "estado ok" : "muted", style: "margin:0" },
        d.posicion
          ? (d.gps_activo ? "Llegando ubicación del camión ahora. " : "Sin ubicación reciente: la última llegó ") + (d.gps_activo ? "" : hace(d.posicion.actualizado) + ".")
          : "Todavía no llegó ninguna ubicación del camión."),
      el("p", { class: "muted", style: "margin:0" },
        "Que una cuenta tenga la sesión iniciada no significa que haya un conductor activo. Solo se marca «Conductor» a la sesión que está enviando la ubicación GPS en este momento; todas las demás figuran como «Administrador»."),
      lista.length
        ? tabla(["Cuenta", "Aparato", "Rol", "Entró", "Última actividad", ""], lista.map((u) => [
            u.email || "—", u.aparato,
            el("span", { class: "etiqueta " + (u.rol === "Conductor" ? "ok" : "") }, u.rol),
            fecha(u.creado), hace(u.actividad),
            el("button", { class: "btn btn-ghost chico", type: "button", onclick: async () => {
              if (!confirm("¿Cerrar esta sesión? Quien la esté usando tendrá que volver a entrar.")) return;
              await conMensaje(() => rpc("admin_cerrar_dispositivo", { p_id: u.id }), "Sesión cerrada.");
              conductores(v);
            } }, "Cerrar sesión")]))
        : el("p", { class: "muted" }, "No hay sesiones iniciadas ahora mismo."),
      el("p", { class: "muted", style: "margin:0;font-size:.9rem" }, enviando ? enviando + " sesión enviando GPS." : "Ninguna sesión está enviando GPS.")));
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

  // ---------- 6. Mapa en vivo + algoritmo ----------
  // Usa los mismos módulos que la página de vecinos (AppData, AppMap), pero SIN main.js.
  let mapaListo = false, mapaTimer = null, calleDeCuadra = {};
  async function mapa(v) {
    v.replaceChildren();                       // la sección del mapa vive fuera de #vista
    if (!window.L || !window.AppMap || !window.AppData) {
      return v.replaceChildren(el("section", { class: "card caja" }, el("p", { class: "error" }, "No se pudo cargar el mapa (Leaflet). Revisa tu conexión y recarga.")));
    }
    if (!mapaListo) {
      try {
        AppMap.iniciar();
        AppMap.pintarZona(await AppData.zona());
        const calles = await AppData.calles();
        (calles.features || []).forEach((f) => { calleDeCuadra[f.properties.id] = f.properties.calle_id || f.properties.calle || f.properties.id; });
        const e = await AppData.estados();
        AppMap.pintarCalles(calles, e.estados, e.progreso);
        mapaListo = true;
      } catch (err) { console.error(err); $("#mapa-info").textContent = "No se pudo dibujar el mapa: " + err.message; return msg("No se pudo dibujar el mapa: " + err.message, true); }
    } else {
      window.dispatchEvent(new Event("resize"));   // Leaflet recalcula su tamaño al volver a mostrarse
    }
    refrescarMapa();
    clearInterval(mapaTimer);
    mapaTimer = setInterval(() => { if (pestanaActual === "mapa" && !$("#panel").hidden) refrescarMapa(); else clearInterval(mapaTimer); }, 10000);
    algoritmo();
  }
  async function refrescarMapa() {
    try {
      const e = await AppData.estados();
      AppMap.actualizarEstados(e.estados, e.progreso);
      const c = await AppData.camion();
      AppMap.mostrarCamion(c || null);
      $("#mapa-info").textContent = c ? "Camión con señal reciente: aparece en el mapa." : "Sin señal reciente del camión (el mapa solo lo muestra si la ubicación tiene menos de 30 s).";
    } catch (err) { $("#mapa-info").textContent = "No se pudo actualizar: " + err.message; }
  }

  let algoritmoCargado = false;
  async function algoritmo() {
    if (algoritmoCargado) return;
    const cuerpo = $("#algoritmo-cuerpo");
    try {
      const d = await rpc("admin_algoritmo", {});
      const cuadras = (d.cuadras || []).slice().sort((a, b) => (a.orden || 0) - (b.orden || 0));
      const sig = (c) => (c.siguientes && c.siguientes.length) ? limpio(c.siguientes[0].nombre || c.siguientes[0].id) + " (" + Math.round(c.siguientes[0].p * 100) + " %)" : "—";
      const fila = (c) => {
        const tr = el("tr", { class: "enlace", tabindex: "0", title: "Ver en el mapa" }, ...[c.orden, limpio(c.nombre), c.hora || "sin datos", c.dias || 0, sig(c)].map((x) => el("td", null, x)));
        const ir = () => { try { AppMap.enfocarCalle(calleDeCuadra[c.id] || c.id); window.scrollTo({ top: $("#map").getBoundingClientRect().top + window.scrollY - 80, behavior: "smooth" }); } catch (_) { /* sin enfoque */ } };
        tr.addEventListener("click", ir);
        tr.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); ir(); } });
        return tr;
      };
      cuerpo.replaceChildren(
        el("p", { class: "muted" }, "Datos de " + (d.dias || 0) + " día(s) de recorrido. Mientras haya pocos días, las horas y los pasos aprendidos son aproximados."),
        el("ul", { class: "muted" },
          el("li", null, "El celular del conductor manda su ubicación cada 5 segundos. La base la compara con puntos de control cada 8 m sobre cada cuadra y marca en verde la que se está recorriendo."),
          el("li", null, "Cada vez que el camión pasa de una cuadra a otra se guarda el paso. Con los días, el sistema sabe a qué cuadra suele seguir (columna «Sigue»)."),
          el("li", null, "Aviso de cuadra: si, por esos pasos, es 70 % o más probable que el camión llegue a la cuadra del vecino en 3 cuadras o menos, se le avisa. Si el camión lleva 4 min sin avanzar, se pausa."),
          el("li", null, "Sin servicio: se activa a mano, o solo si el camión está a más de 8 km de la zona, a más de 800 m pasados 15 min de la hora de inicio sin haber entrado, o a más de 300 m y 20 min casi quieto. A los 30 min sin entrar a la zona solo aparece una franja de sospecha."),
          el("li", null, "Camión estimado: sigue la hora típica de cada cuadra (la mediana de los días registrados). No es una ubicación real.")),
        el("div", { class: "tabla" }, el("table", null,
          el("thead", null, el("tr", null, ["Orden", "Cuadra", "Hora típica", "Días", "Sigue"].map((t) => el("th", { scope: "col" }, t)))),
          el("tbody", null, cuadras.map(fila)))));
      algoritmoCargado = true;
    } catch (err) { cuerpo.replaceChildren(el("p", { class: "error" }, "No se pudo cargar el algoritmo: " + err.message)); }
  }

  sb.auth.getSession().then(({ data }) => { if (data.session) entrar(); else mostrar(false); });
})();
