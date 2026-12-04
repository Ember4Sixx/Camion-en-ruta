/* Camión En Ruta · listas largas plegables en vecinos.html
   - "Estado por calle": en el teléfono empieza cerrada (se abre con la flechita); en pantalla grande, abierta.
   - Horarios: la columna "Calles" se muestra plegada ("Ver las calles"), porque es muy larga.
   main.js reconstruye estas listas en cada actualización, así que se vuelve a aplicar con un observador. */
(function () {
  "use strict";
  const lista = document.getElementById("lista-plegable");
  if (lista && window.matchMedia && !window.matchMedia("(min-width: 900px)").matches) lista.open = false;

  const tbody = document.getElementById("tabla-horarios");
  if (!tbody) return;
  function plegarCalles() {
    tbody.querySelectorAll("tr").forEach((tr) => {
      const celda = tr.children[3];                       // 4.ª columna: Calles
      if (!celda || celda.querySelector("details.horario-calles") || !celda.textContent.trim()) return;
      const n = celda.textContent.split(",").filter((x) => x.trim()).length;
      const det = document.createElement("details");
      det.className = "horario-calles";
      const sum = document.createElement("summary");
      sum.textContent = n > 1 ? "Ver las " + n + " calles" : "Ver la calle";
      const cuerpo = document.createElement("div");
      while (celda.firstChild) cuerpo.append(celda.firstChild);
      det.append(sum, cuerpo);
      celda.append(det);
    });
  }
  new MutationObserver(plegarCalles).observe(tbody, { childList: true });
  plegarCalles();
})();
