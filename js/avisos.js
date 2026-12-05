/* ==========================================================
   Camión En Ruta · avisos (vecinos.html)
   Botón "Activar avisos": pide permiso de notificaciones, crea la
   suscripción del navegador y la guarda en Supabase junto con el TRAMO
   del vecino (una calle tiene varias cuadras y el camión pasa por cada
   uno a una hora distinta). La función avisar-retrasos le manda avisos
   aunque la página esté cerrada (el service worker sw.js los muestra).
   Necesita en js/config.js:  avisos: { vapidPublica: "..." }
   ========================================================== */
(function () {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const caja = document.getElementById("avisos");
  if (!caja) return;
  if (window.top !== window.self) return; // dentro del panel de administración (vista de vecinos) no se piden avisos
  const boton = document.getElementById("avisos-boton");
  const estado = document.getElementById("avisos-estado");
  const selCalle = document.getElementById("avisos-calle");
  const clave = cfg.avisos && cfg.avisos.vapidPublica;
  const sb = cfg.supabase || {};

  const soporta = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const esIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const enPantallaInicio = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

  let popup = null, popupSelect = null, popupTramo = null, popupBoton = null, popupMsg = null;

  // Selector de tramo de la tarjeta: si vecinos.html no lo trae, se crea debajo del de calle
  let selTramo = document.getElementById("avisos-tramo");
  if (!selTramo && selCalle && selCalle.parentElement) {
    const et = document.createElement("label");
    et.className = selCalle.parentElement.className;
    et.appendChild(document.createTextNode("Mi cuadra"));
    selTramo = document.createElement("select");
    selTramo.id = "avisos-tramo";
    et.appendChild(selTramo);
    selCalle.parentElement.insertAdjacentElement("afterend", et);
  }

  function mostrar(texto, opciones) {
    const op = opciones || {};
    estado.textContent = texto;
    estado.className = "avisos-estado" + (op.ok ? " ok" : "") + (op.error ? " error" : "");
    boton.hidden = !op.boton;
    if (op.boton) boton.textContent = op.boton;
    boton.disabled = false;
    if (popup) popupEstado(texto, op);
  }

  function claveEnBytes(b64) {
    const relleno = "=".repeat((4 - (b64.length % 4)) % 4);
    const crudo = atob((b64 + relleno).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(crudo, (c) => c.charCodeAt(0));
  }

  const cabeceras = () => ({ apikey: sb.anonKey, Authorization: "Bearer " + sb.anonKey });

  async function rpc(nombre, datos) {
    const r = await fetch(sb.url + "/rest/v1/rpc/" + nombre, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, cabeceras()),
      body: JSON.stringify(datos)
    });
    if (!r.ok) throw new Error("Supabase respondió " + r.status);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  }

  async function leer(ruta) {
    const r = await fetch(sb.url + "/rest/v1/" + ruta, { headers: cabeceras() });
    if (!r.ok) throw new Error(r.status);
    return r.json();
  }

  async function guardar(sub, tramo) {
    const j = sub.toJSON();
    await rpc("guardar_suscripcion", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_ruta: null, p_calle: null, p_tramo: tramo });
  }

  // ---------- Calles y tramos ----------
  const GUARDADO = "tramoAvisos";
  const VERSION_REGISTRO = "3"; // súbela (4, 5…) para obligar a todos a volver a elegir y activar los avisos
  const VERSION_CLAVE = "avisosVersion";
  let CALLES = [], TRAMOS = [], HORAS = {};

  function tramoGuardado() { try { return localStorage.getItem(GUARDADO) || ""; } catch (e) { return ""; } }

  // "Calle X · entre A y B" -> "Entre A y B"; "Avenida X · sentido norte · entre A y B" -> "Sentido norte · entre A y B"
  function etiqueta(t) {
    const partes = t.nombre.split(" · ");
    partes.shift();
    let txt = partes.join(" · ") || "Toda la calle";
    txt = txt.charAt(0).toUpperCase() + txt.slice(1);
    return HORAS[t.id] ? txt + " · pasa ~" + HORAS[t.id] : txt;
  }

  function opcion(valor, texto) {
    const o = document.createElement("option");
    o.value = valor;
    o.textContent = texto;
    return o;
  }

  function llenarCalles(sel, textoVacio) {
    if (!sel) return;
    sel.replaceChildren(opcion("", textoVacio));
    CALLES.forEach((c) => sel.appendChild(opcion(c.id, c.nombre)));
  }

  // Rellena el selector de tramos de una calle; si la calle solo tiene un tramo, lo elige sola
  function llenarTramos(sel, calleId, valor) {
    if (!sel) return;
    if (!calleId) {
      sel.replaceChildren(opcion("", "Primero elige tu calle"));
      sel.disabled = true;
      return;
    }
    const lista = TRAMOS.filter((t) => t.calle_id === calleId);
    sel.disabled = false;
    sel.replaceChildren(opcion("", "¿En qué cuadra vives?"));
    lista.forEach((t) => sel.appendChild(opcion(t.id, etiqueta(t))));
    sel.value = lista.length === 1 ? lista[0].id : (valor || "");
  }

  function textoTramo(id) {
    const t = TRAMOS.find((x) => x.id === id);
    if (!t) return "";
    const c = CALLES.find((x) => x.id === t.calle_id);
    const partes = t.nombre.split(" · ");
    partes.shift();
    const lugar = partes.join(" · ").toLowerCase();
    return (c ? c.nombre : "") + (lugar ? " (" + lugar + ")" : "");
  }

  function aplicarGuardado() {
    const id = tramoGuardado();
    const t = TRAMOS.find((x) => x.id === id);
    if (selCalle) selCalle.value = t ? t.calle_id : "";
    llenarTramos(selTramo, t ? t.calle_id : "", id);
    if (popupSelect) {
      popupSelect.value = t ? t.calle_id : "";
      llenarTramos(popupTramo, t ? t.calle_id : "", id);
      popupBoton.disabled = !popupTramo.value;
    }
  }

  async function cargarCalles() {
    if (!selCalle || !sb.url) return;
    try {
      const [calles, tramos, rt, horas] = await Promise.all([
        leer("calles?select=id,nombre&order=nombre"),
        leer("tramos?select=id,nombre,calle_id,carril,k&order=calle_id,carril,k"),
        leer("ruta_tramos?select=tramo_id").catch(() => null),
        rpc("horas_tipicas_tramos", {}).catch(() => ({}))
      ]);
      const enRuta = rt ? new Set(rt.map((x) => x.tramo_id)) : null;
      TRAMOS = tramos.filter((t) => !enRuta || enRuta.has(t.id));
      const conTramos = new Set(TRAMOS.map((t) => t.calle_id));
      CALLES = calles.filter((c) => conTramos.has(c.id));
      HORAS = horas || {};
      llenarCalles(selCalle, "Elige tu calle");
      llenarCalles(popupSelect, "Elige tu calle…");
      aplicarGuardado();
    } catch (e) {
      selCalle.replaceChildren(opcion("", "No se pudieron cargar las calles"));
      if (popupSelect) popupSelect.replaceChildren(opcion("", "No se pudieron cargar las calles"));
    }
  }

  async function guardarSeleccion() {
    const tramo = selTramo ? selTramo.value : "";
    try { localStorage.setItem(GUARDADO, tramo); } catch (e) { /* sin almacenamiento */ }
    const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
    const sub = reg && (await reg.pushManager.getSubscription().catch(() => null));
    if (!sub || Notification.permission !== "granted") return; // todavía no activó: se guarda al activar
    if (!tramo) return mostrar("Elige tu cuadra para recibir el aviso en el momento justo.", { boton: "Desactivar avisos" });
    try {
      await guardar(sub, tramo);
      mostrar("Listo: te avisaremos cuando el camión se acerque a " + textoTramo(tramo) + ".", { ok: true, boton: "Desactivar avisos" });
    } catch (e) {
      mostrar("No se pudo guardar tu cuadra (" + e.message + "). Inténtalo otra vez.", { error: true, boton: "Desactivar avisos" });
    }
  }

  if (selCalle) selCalle.addEventListener("change", () => {
    llenarTramos(selTramo, selCalle.value, "");
    if (selTramo && selTramo.value) guardarSeleccion(); // calle con un solo tramo
  });
  if (selTramo) selTramo.addEventListener("change", guardarSeleccion);

  async function registro() {
    const reg = await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    return reg;
  }

  async function activar() {
    const tramo = selTramo ? selTramo.value : "";
    if (!tramo) return mostrar("Elige tu calle y tu cuadra para activar los avisos.", { error: true, boton: "Activar avisos" });
    boton.disabled = true;
    estado.textContent = "Activando…";
    try {
      const permiso = await Notification.requestPermission();
      if (permiso !== "granted") {
        return mostrar("No diste permiso de notificaciones. Para activarlo: toca el candado junto a la dirección → Notificaciones → Permitir, y vuelve a intentar.", { error: true, boton: "Activar avisos" });
      }
      const reg = await registro();
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveEnBytes(clave) });
      await guardar(sub, tramo);
      try { localStorage.setItem(GUARDADO, tramo); localStorage.setItem(VERSION_CLAVE, VERSION_REGISTRO); } catch (e) { /* sin almacenamiento */ }
      cerrarPopup();
      mostrar("Avisos activados para " + textoTramo(tramo) + ". Te llegará una notificación cuando el camión se acerque a tu cuadra o si se retrasa o se adelanta, aunque cierres esta página.", { ok: true, boton: "Desactivar avisos" });
    } catch (e) {
      mostrar("No se pudieron activar los avisos (" + e.message + "). Revisa tu conexión e inténtalo otra vez.", { error: true, boton: "Activar avisos" });
    }
  }

  async function desactivar() {
    boton.disabled = true;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub) {
        await rpc("borrar_suscripcion", { p_endpoint: sub.endpoint }).catch(() => {});
        await sub.unsubscribe();
      }
      mostrar("Avisos desactivados.", { boton: "Activar avisos" });
    } catch (e) {
      mostrar("No se pudieron desactivar (" + e.message + ").", { error: true, boton: "Desactivar avisos" });
    }
  }

  boton.addEventListener("click", () => {
    if (boton.textContent.indexOf("Desactivar") === 0) desactivar();
    else activar();
  });

  // ---------- Reinicio de registros viejos ----------
  // Quien activó los avisos con una versión anterior (sin tramo) se "olvida": vuelve a ver el pop-up
  // y elige calle y tramo de nuevo.
  async function reiniciarSiHaceFalta() {
    let version = null;
    try { version = localStorage.getItem(VERSION_CLAVE); } catch (e) { return; }
    if (version === VERSION_REGISTRO) return;
    try {
      if (soporta) {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg && (await reg.pushManager.getSubscription());
        if (sub) {
          await rpc("borrar_suscripcion", { p_endpoint: sub.endpoint }).catch(() => {});
          await sub.unsubscribe();
        }
      }
      localStorage.removeItem(GUARDADO);
      localStorage.removeItem("calleAvisos");
    } catch (e) { /* se intenta de nuevo la próxima vez */ }
  }

  // ---------- Pop-up de pantalla completa (a quien todavía no tiene avisos) ----------
  function crearPopup() {
    popup = document.createElement("div");
    popup.className = "popup-avisos";
    popup.hidden = true;
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-modal", "true");
    popup.setAttribute("aria-labelledby", "popup-titulo");
    popup.innerHTML =
      '<div class="popup-caja">' +
        '<p class="popup-icono" aria-hidden="true">🚛</p>' +
        '<h2 id="popup-titulo">¡No dejes que el camión te gane!</h2>' +
        '<p class="popup-texto">Dinos tu calle y tu cuadra (el camión pasa por cada cuadra a una hora distinta) y activa los avisos: te mandamos una notificación cuando esté por llegar a donde vives. Es gratis, no pedimos tu nombre ni tu número.</p>' +
        '<div class="popup-formulario">' +
          '<label class="popup-etiqueta">Mi calle<select id="popup-calle"><option value="">Cargando calles…</option></select></label>' +
          '<label class="popup-etiqueta">Mi cuadra<select id="popup-tramo" disabled><option value="">Primero elige tu calle</option></select></label>' +
          '<button type="button" class="btn btn-primary popup-activar" disabled>Activar avisos</button>' +
        '</div>' +
        '<p class="popup-estado" role="status" aria-live="polite"></p>' +
        '<button type="button" class="popup-cerrar">Ahora no</button>' +
      '</div>';
    document.body.appendChild(popup);
    popupSelect = popup.querySelector("#popup-calle");
    popupTramo = popup.querySelector("#popup-tramo");
    popupBoton = popup.querySelector(".popup-activar");
    popupMsg = popup.querySelector(".popup-estado");
    popupSelect.addEventListener("change", () => {
      llenarTramos(popupTramo, popupSelect.value, "");
      popupBoton.disabled = !popupTramo.value;
    });
    popupTramo.addEventListener("change", () => { popupBoton.disabled = !popupTramo.value; });
    popupBoton.addEventListener("click", () => {
      if (!popupTramo.value) return;
      if (selCalle) selCalle.value = popupSelect.value; // misma elección en la tarjeta de la página
      llenarTramos(selTramo, popupSelect.value, popupTramo.value);
      popupBoton.disabled = true;
      activar();
    });
    popup.querySelector(".popup-cerrar").addEventListener("click", cerrarPopup);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") cerrarPopup(); });
  }

  function popupEstado(texto, op) {
    popupMsg.textContent = texto;
    popupMsg.className = "popup-estado" + (op && op.error ? " error" : "");
    if (popupTramo.value) popupBoton.disabled = false;
  }

  function abrirPopup(soloMensaje) {
    if (!popup) return;
    popup.querySelector(".popup-formulario").hidden = !!soloMensaje;
    if (soloMensaje) { popupMsg.textContent = soloMensaje; popupMsg.className = "popup-estado"; }
    popup.hidden = false;
    document.body.classList.add("popup-abierto");
    (soloMensaje ? popup.querySelector(".popup-cerrar") : popupSelect).focus();
  }

  function cerrarPopup() {
    if (!popup || popup.hidden) return;
    popup.hidden = true;
    document.body.classList.remove("popup-abierto");
  }

  async function revisarPopup() {
    if (!clave || !sb.url) return;
    crearPopup();
    llenarCalles(popupSelect, "Elige tu calle…");
    aplicarGuardado();
    if (!soporta) {
      return abrirPopup(esIOS && !enPantallaInicio
        ? "En iPhone: toca Compartir → \"Agregar a pantalla de inicio\", abre la página desde ese ícono y activa los avisos ahí."
        : "Este navegador no permite notificaciones. Abre esta página con Chrome en Android para recibir los avisos de tu cuadra.");
    }
    if (Notification.permission === "denied") {
      return abrirPopup("Bloqueaste las notificaciones de esta página. Para recibir los avisos: toca el candado junto a la dirección → Notificaciones → Permitir, y recarga la página.");
    }
    let activo = false;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      activo = !!sub && Notification.permission === "granted" && !!tramoGuardado();
    } catch (e) { /* se muestra el pop-up */ }
    if (!activo) abrirPopup(null);
  }

  // ---------- Estado inicial ----------
  async function iniciar() {
    if (!clave || !sb.url) return mostrar("Los avisos todavía no están configurados en esta página.");
    if (!soporta) {
      if (esIOS && !enPantallaInicio) {
        return mostrar("En iPhone: toca Compartir → \"Agregar a pantalla de inicio\", abre la página desde ese ícono y activa los avisos ahí.");
      }
      return mostrar("Este navegador no permite notificaciones. Prueba con Chrome en Android.");
    }
    if (Notification.permission === "denied") {
      return mostrar("Bloqueaste las notificaciones de esta página. Para activarlas: candado junto a la dirección → Notificaciones → Permitir, y recarga.", { error: true });
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub && Notification.permission === "granted") {
        if (tramoGuardado()) guardar(sub, tramoGuardado()).catch(() => {}); // por si se borró en Supabase, se vuelve a guardar
        else return mostrar("Elige tu calle y tu cuadra para recibir los avisos.", { boton: "Activar avisos" });
        return mostrar("Avisos activados en este celular.", { ok: true, boton: "Desactivar avisos" });
      }
    } catch (e) { /* sigue abajo */ }
    mostrar("Recibe una notificación cuando el camión se acerque a tu cuadra, o si sale tarde o antes de su hora.", { boton: "Activar avisos" });
  }

  llenarTramos(selTramo, "", "");
  reiniciarSiHaceFalta().then(() => { iniciar(); revisarPopup().then(cargarCalles); });
})();
