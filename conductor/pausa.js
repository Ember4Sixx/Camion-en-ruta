/* ==========================================================
   Camión En Ruta · pausa remota de la ubicación (app del conductor)
   Cárgalo ANTES de app.js. Cada 10 s pregunta a Supabase (gps_pausado) si la
   administración pausó el envío. Si está en pausa:
     · se APAGA el GPS del celular (no se lee ni se envía nada),
     · la sesión NO se cierra y la app sigue instalada y abierta,
     · al reanudar desde el panel, el GPS vuelve solo (sin tocar nada en el celular).
   Funciona envolviendo navigator.geolocation: app.js no se modifica.
   Además el servidor descarta cualquier posición que llegue durante la pausa.
   ========================================================== */
(function () {
  "use strict";
  const sbc = (window.APP_CONFIG && window.APP_CONFIG.supabase) || {};
  const g = navigator.geolocation;
  if (!g || !sbc.url) return;

  const real = g.watchPosition.bind(g), realClear = g.clearWatch.bind(g);
  let ok = null, err = null, opts = null, realId = null;
  let activo = false, pausado = false, listo = false;
  const TEXTO = "Ubicación en pausa por la administración. Tu sesión sigue iniciada y se reanuda sola.";

  function aviso() {
    const m = document.getElementById("msg"), e = document.getElementById("estado-texto");
    if (m) { m.textContent = pausado ? TEXTO : ""; m.className = ""; }
    if (e && pausado) e.textContent = "Ubicación en pausa";
  }
  function arrancar() { if (realId === null && ok) realId = real(ok, err, opts); }
  function parar() { if (realId !== null) { realClear(realId); realId = null; } }
  function pausar() {
    parar();
    if (err) err({ code: 2, message: "pausa" }); // app.js deja de enviar ("sin señal") pero no cierra nada
    aviso();
  }

  g.watchPosition = function (s, e, o) {
    ok = s; err = e; opts = o; activo = true;
    if (listo) { if (pausado) pausar(); else arrancar(); }
    return 1; // id virtual: app.js solo lo guarda y lo devuelve a clearWatch
  };
  g.clearWatch = function (id) {
    if (id === 1) { activo = false; parar(); ok = err = null; return; }
    realClear(id);
  };

  async function consultar() {
    try {
      const r = await fetch(sbc.url + "/rest/v1/rpc/gps_pausado", {
        method: "POST",
        headers: { apikey: sbc.anonKey, Authorization: "Bearer " + sbc.anonKey, "Content-Type": "application/json" },
        body: "{}"
      });
      if (!r.ok) return;
      const p = (await r.json()) === true;
      if (p !== pausado) {
        pausado = p;
        if (activo) { if (p) pausar(); else { arrancar(); aviso(); } } else aviso();
      }
    } catch (e) { /* sin conexión: se mantiene el último estado */ }
    finally {
      if (!listo) { listo = true; if (activo) { if (pausado) pausar(); else arrancar(); } }
    }
  }
  consultar();
  setInterval(consultar, 10000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") consultar(); });
})();
