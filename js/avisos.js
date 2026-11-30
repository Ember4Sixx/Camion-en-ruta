/* ==========================================================
   Camión En Ruta · avisos de retraso (vecinos.html)
   Botón "Activar avisos": pide permiso de notificaciones, crea la
   suscripción del navegador y la guarda en Supabase. Desde ese momento
   la función avisar-retrasos puede mandarle avisos aunque la página
   esté cerrada (el service worker sw.js los muestra).
   Necesita en js/config.js:  avisos: { vapidPublica: "..." }
   ========================================================== */
(function () {
  "use strict";

  const cfg = window.APP_CONFIG || {};
  const caja = document.getElementById("avisos");
  if (!caja) return;
  const boton = document.getElementById("avisos-boton");
  const estado = document.getElementById("avisos-estado");
  const selCalle = document.getElementById("avisos-calle");
  const clave = cfg.avisos && cfg.avisos.vapidPublica;
  const sb = cfg.supabase || {};

  const soporta = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const esIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const enPantallaInicio = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

  function mostrar(texto, opciones) {
    const op = opciones || {};
    estado.textContent = texto;
    estado.className = "avisos-estado" + (op.ok ? " ok" : "") + (op.error ? " error" : "");
    boton.hidden = !op.boton;
    if (op.boton) boton.textContent = op.boton;
    boton.disabled = false;
    if (popup) popupEstado(texto, op); // el pop-up repite el mismo mensaje
  }

  // La clave pública VAPID viene en base64url; el navegador la pide como bytes
  function claveEnBytes(b64) {
    const relleno = "=".repeat((4 - (b64.length % 4)) % 4);
    const crudo = atob((b64 + relleno).replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(crudo, (c) => c.charCodeAt(0));
  }

  // Llama a una función de Supabase (guardar_suscripcion / borrar_suscripcion)
  async function rpc(nombre, datos) {
    const r = await fetch(sb.url + "/rest/v1/rpc/" + nombre, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: sb.anonKey, Authorization: "Bearer " + sb.anonKey },
      body: JSON.stringify(datos)
    });
    if (!r.ok) throw new Error("Supabase respondió " + r.status);
  }

  // calle: id de la calle, "" = quitarla, null = no cambiarla
  async function guardar(sub, calle) {
    const j = sub.toJSON();
    await rpc("guardar_suscripcion", { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth, p_ruta: null, p_calle: calle === undefined ? null : calle });
  }

  // ---------- Calle del vecino ----------
  const GUARDADA = "calleAvisos";
  const VERSION_REGISTRO = "2"; // súbela (3, 4…) para obligar a todos a volver a elegir calle y activar los avisos
  const VERSION_CLAVE = "avisosVersion";
  function calleGuardada() { try { return localStorage.getItem(GUARDADA) || ""; } catch (e) { return ""; } }
  function nombreCalle() { const o = selCalle && selCalle.options[selCalle.selectedIndex]; return o && o.value ? o.textContent : ""; }

  async function cargarCalles() {
    if (!selCalle || !sb.url) return;
    try {
      const r = await fetch(sb.url + "/rest/v1/calles?select=id,nombre&order=nombre", { headers: { apikey: sb.anonKey, Authorization: "Bearer " + sb.anonKey } });
      if (!r.ok) throw new Error(r.status);
      const calles = await r.json();
      const opciones = calles.map((c) => '<option value="' + c.id + '">' + c.nombre + "</option>").join("");
      selCalle.innerHTML = '<option value="">Elige tu calle (opcional)</option>' + opciones;
      selCalle.value = calleGuardada();
      if (popupSelect) {
        popupSelect.innerHTML = '<option value="">Elige tu calle…</option>' + opciones;
        popupSelect.value = calleGuardada();
        popupBoton.disabled = !popupSelect.value;
      }
    } catch (e) {
      selCalle.innerHTML = '<option value="">No se pudieron cargar las calles</option>';
      if (popupSelect) popupSelect.innerHTML = '<option value="">No se pudieron cargar las calles</option>';
    }
  }

  if (selCalle) selCalle.addEventListener("change", async () => {
    try { localStorage.setItem(GUARDADA, selCalle.value); } catch (e) { /* sin almacenamiento */ }
    const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
    const sub = reg && (await reg.pushManager.getSubscription().catch(() => null));
    if (!sub || Notification.permission !== "granted") return; // todavía no activó: se guarda al activar
    try {
      await guardar(sub, selCalle.value);
      mostrar(selCalle.value ? "Listo: te avisaremos cuando el camión se acerque a " + nombreCalle() + "." : "Ya no recibirás el aviso de tu calle.", { ok: true, boton: "Desactivar avisos" });
    } catch (e) {
      mostrar("No se pudo guardar tu calle (" + e.message + "). Inténtalo otra vez.", { error: true, boton: "Desactivar avisos" });
    }
  });

  async function registro() {
    const reg = await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    return reg;
  }

  async function activar() {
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
      await guardar(sub, selCalle ? selCalle.value : null);
      try { localStorage.setItem(GUARDADA, selCalle ? selCalle.value : ""); localStorage.setItem(VERSION_CLAVE, VERSION_REGISTRO); } catch (e) { /* sin almacenamiento */ }
      cerrarPopup();
      mostrar("Avisos activados" + (nombreCalle() ? " para " + nombreCalle() : "") + ". Te llegará una notificación cuando el camión se acerque" + (nombreCalle() ? " a tu calle" : "") + " o si se retrasa o se adelanta, aunque cierres esta página.", { ok: true, boton: "Desactivar avisos" });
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
  // Los celulares que activaron los avisos antes de esta versión (sin calle elegida con el pop-up)
  // se "olvidan": se quita su suscripción del navegador y de Supabase y se borra la calle guardada.
  // Así vuelven a ver el pop-up y tienen que elegir calle y activar los avisos de nuevo.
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
      localStorage.removeItem(GUARDADA);
    } catch (e) { /* si algo falla, se intenta de nuevo la próxima vez */ }
  }

  // ---------- Pop-up de pantalla completa (a quien todavía no tiene avisos) ----------
  // Sale cada vez que se abre la página hasta que el vecino active los avisos y elija su calle.
  // Se puede cerrar ("Ahora no"), pero está hecho para animarlo a activarlos.
  let popup = null, popupSelect = null, popupBoton = null, popupMsg = null;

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
        '<p class="popup-texto">Dinos tu calle y activa los avisos: te mandamos una notificación al celular cuando el camión esté por llegar a tu calle. Es gratis, no pedimos tu nombre ni tu número.</p>' +
        '<div class="popup-formulario">' +
          '<label class="popup-etiqueta">Mi calle<select id="popup-calle"><option value="">Cargando calles…</option></select></label>' +
          '<button type="button" class="btn btn-primary popup-activar" disabled>Activar avisos</button>' +
        '</div>' +
        '<p class="popup-estado" role="status" aria-live="polite"></p>' +
        '<button type="button" class="popup-cerrar">Ahora no</button>' +
      '</div>';
    document.body.appendChild(popup);
    popupSelect = popup.querySelector("#popup-calle");
    popupBoton = popup.querySelector(".popup-activar");
    popupMsg = popup.querySelector(".popup-estado");
    popupSelect.addEventListener("change", () => { popupBoton.disabled = !popupSelect.value; });
    popupBoton.addEventListener("click", () => {
      if (!popupSelect.value) return;
      if (selCalle) selCalle.value = popupSelect.value; // misma elección en la tarjeta de la página
      popupBoton.disabled = true;
      activar();
    });
    popup.querySelector(".popup-cerrar").addEventListener("click", cerrarPopup);
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") cerrarPopup(); });
  }

  function popupEstado(texto, op) {
    popupMsg.textContent = texto;
    popupMsg.className = "popup-estado" + (op && op.error ? " error" : "");
    if (popupSelect.value) popupBoton.disabled = false;
  }

  function abrirPopup(soloMensaje) {
    if (!popup) return;
    // soloMensaje: el navegador no puede activar avisos; se muestra la explicación y nada más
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
    if (!clave || !sb.url) return;                       // avisos sin configurar: no molestar
    crearPopup();
    if (!soporta) {
      return abrirPopup(esIOS && !enPantallaInicio
        ? "En iPhone: toca Compartir → \"Agregar a pantalla de inicio\", abre la página desde ese ícono y activa los avisos ahí."
        : "Este navegador no permite notificaciones. Abre esta página con Chrome en Android para recibir los avisos de tu calle.");
    }
    if (Notification.permission === "denied") {
      return abrirPopup("Bloqueaste las notificaciones de esta página. Para recibir los avisos: toca el candado junto a la dirección → Notificaciones → Permitir, y recarga la página.");
    }
    let activo = false;
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      activo = !!sub && Notification.permission === "granted" && !!calleGuardada();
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
        if (calleGuardada()) guardar(sub, calleGuardada()).catch(() => {}); // por si se borró en Supabase, se vuelve a guardar
        else return mostrar("Elige tu calle para recibir los avisos de tu calle.", { boton: "Activar avisos" });
        return mostrar("Avisos activados en este celular.", { ok: true, boton: "Desactivar avisos" });
      }
    } catch (e) { /* sigue abajo */ }
    mostrar("Recibe una notificación cuando el camión se acerque a tu calle, o si sale tarde o antes de su hora.", { boton: "Activar avisos" });
  }

  cargarCalles();
  reiniciarSiHaceFalta().then(() => { iniciar(); revisarPopup(); });
})();
