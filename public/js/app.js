// Neo Captura: interfaz. Todo ocurre en el navegador; los ficheros se guardan en el ordenador del usuario.
import { Captura, MM_POR_NCODE } from "./modelo.js";
import { exportarTarea, nombreBase, slug, sello, RE_PARTICIPANTE, VERSION_APP, UNIDADES_POR_MM, ALTO_HOJA_MM } from "./exportar.js";
import { Guardado } from "./guardado.js";
import { Boligrafo, soporteBluetooth } from "./boligrafo.js";
import { Reproductor, leerGrabacion } from "./reproduccion.js";
import { Lienzo } from "./lienzo.js";

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 0) => Number(v).toLocaleString("es-ES", { minimumFractionDigits: d, maximumFractionDigits: d });
const seg = (ms) => `${fmt(ms / 1000, 1)} s`;
const RE_PAGINA = /^\d+\.\d+\.\d+\.\d+$/;
const LS = {
  leer(k, def) { try { const v = localStorage.getItem(`neo-captura.${k}`); return v == null ? def : JSON.parse(v); } catch { return def; } },
  escribir(k, v) { try { localStorage.setItem(`neo-captura.${k}`, JSON.stringify(v)); } catch { /* solo comodidad */ } },
};
const TAREAS_POR_DEFECTO = ["Frase", "Espiral", "Pentágonos", "Reloj", "Firma", "Libre"].map((nombre) => ({ nombre, pagina: null }));

function normalizarTareas(lista) {
  const usados = new Set();
  const out = [];
  for (const t of Array.isArray(lista) ? lista : []) {
    const nombre = String(t?.nombre ?? "").trim().slice(0, 40);
    if (!nombre) continue;
    let id = slug(nombre), k = 2;
    while (usados.has(id)) id = `${slug(nombre)}-${k++}`;
    usados.add(id);
    out.push({ id, nombre, pagina: RE_PAGINA.test(t?.pagina ?? "") ? t.pagina : null });
  }
  return out.length ? out : normalizarTareas(TAREAS_POR_DEFECTO);
}

// ───────────── Estado ─────────────
let reloj = "real"; // "virtual" mientras se usa el modo de prueba
const captura = new Captura({ ahora: () => (reloj === "virtual" ? repro.ahora() : Date.now()) });
const guardado = new Guardado();
const boli = new Boligrafo(captura, { avisar, cambio: () => { pintarConexion(); pintarBotones(); } });
const repro = new Reproductor(captura, { alCambio: () => { pintarPrueba(); pintarConexion(); pintarBotones(); } });
const lienzo = new Lienzo($("lienzo"), captura, $("lienzoPie"));

let tareas = normalizarTareas(LS.leer("tareas", TAREAS_POR_DEFECTO));
let seleccion = tareas[0].id;
let editando = false;
let ultima = null;     // última tarea terminada, para seguir viendo sus medidas
let pendientes = 0;    // guardados en curso
let huboConexion = false;
const hechas = new Map(); // participante → Map(id de tarea → veces)
const ajustes = { unidadesMm: UNIDADES_POR_MM, altoHoja: ALTO_HOJA_MM, hover: false, auto: false, ...LS.leer("ajustes", {}) };
boli.hover = !!ajustes.hover;

captura.tareaParaPagina = (clave) => (ajustes.auto ? tareas.find((t) => t.pagina === clave) || null : null);
captura.participanteActual = () => {
  const v = $("participante").value.trim();
  return RE_PARTICIPANTE.test(v) && guardado.listo() && (boli.conectado || repro.activo) ? v : null;
};

// ───────────── Avisos ─────────────
function avisar(texto, grave = false, tipo = null) {
  const a = $("aviso");
  $("avisoTexto").textContent = texto;
  a.className = `banda${grave ? " grave" : tipo === "ok" ? " ok" : ""}`;
  a.hidden = false;
}
$("avisoCerrar").onclick = () => { $("aviso").hidden = true; };

// ───────────── Navegador ─────────────
const soporte = soporteBluetooth();
if (!soporte.ok) {
  const textos = {
    ios: "En iPhone y iPad ningún navegador puede conectar con el bolígrafo: Apple no permite Web Bluetooth.",
    firefox: "Firefox no tiene Web Bluetooth y no puede conectar con el bolígrafo.",
    safari: "Safari no tiene Web Bluetooth y no puede conectar con el bolígrafo.",
    http: "Para usar el Bluetooth, esta página debe abrirse con https://.",
    otro: "Este navegador no tiene Web Bluetooth y no puede conectar con el bolígrafo.",
  };
  const b = $("avisoNavegador");
  b.textContent = `${textos[soporte.motivo]} Abre la aplicación en Google Chrome (o Microsoft Edge) en un ordenador con Windows, macOS, Linux o ChromeOS. El modo de prueba sí funciona aquí.`;
  b.hidden = false;
} else {
  boli.precargar().catch((e) => console.error("No se pudo cargar el SDK del bolígrafo", e));
}
if (!guardado.soportaCarpeta) {
  $("btnCarpeta").hidden = true;
  $("carpetaAyuda").textContent = "Este navegador no deja elegir carpeta: cada tarea se descargará como ficheros sueltos, y al final puedes bajarlo todo en un ZIP.";
}

// ───────────── Conexión ─────────────
$("btnConectar").onclick = async () => {
  if (repro.activo) { avisar("Para la reproducción del modo de prueba antes de conectar el bolígrafo.", true); return; }
  if (captura.tarea && reloj === "virtual") { avisar("Termina la tarea del modo de prueba antes de conectar el bolígrafo.", true); return; }
  reloj = "real";
  $("aviso").hidden = true;
  try {
    const ok = await boli.conectar();
    if (ok) {
      huboConexion = true;
      avisar(boli.notasMemoria?.length
        ? "Bolígrafo conectado. Tiene escritura guardada sin conexión: si la necesitas, pulsa «Descargar memoria del bolígrafo»."
        : "Bolígrafo conectado. Ya se puede escribir.", false, "ok");
    }
  } catch (e) {
    avisar(e?.message || String(e), true);
  }
  pintarConexion(); pintarBotones();
};
$("btnDesconectar").onclick = () => boli.desconectar();

function pintarConexion() {
  const luz = $("luz"), txt = $("estadoTexto");
  if (repro.activo) { luz.className = "luz prueba"; txt.textContent = "Reproduciendo grabación (modo de prueba)"; }
  else if (boli.estado === "conectado") { luz.className = "luz ok"; txt.textContent = "Bolígrafo conectado"; }
  else if (boli.estado === "conectando") { luz.className = "luz aviso"; txt.textContent = "Conectando…"; }
  else if (huboConexion) { luz.className = "luz mal"; txt.textContent = "Bolígrafo desconectado"; }
  else { luz.className = "luz"; txt.textContent = "Sin conectar"; }
  const conectado = boli.estado === "conectado";
  $("btnConectar").hidden = conectado;
  $("btnConectar").disabled = !soporte.ok || boli.estado === "conectando";
  $("btnConectar").textContent = boli.estado === "conectando" ? "Conectando…" : "Conectar bolígrafo";
  $("btnDesconectar").hidden = !conectado;
  pintarCabecera();
}

function pintarCabecera() {
  const v = captura.boli.version, e = captura.boli.estado;
  const partes = [];
  if (v) partes.push(`${v.subName || v.deviceName}${v.subName && v.deviceName ? ` (${v.deviceName})` : ""}`, `firmware ${v.firmware}`);
  if (e) partes.push(`batería ${e.battery} %${e.charging ? " (cargando)" : ""}`);
  $("infoBoli").textContent = partes.join(" · ");
  const d = captura.reloj.desfase(captura.boli.mac);
  $("infoReloj").textContent = d ? `reloj del bolígrafo ${d.ms >= 0 ? "+" : "−"}${fmt(Math.abs(d.ms) / 1000, 2)} s` : "";
  $("infoReloj").title = d ? `Desfase medido (bolígrafo − ordenador) con ${d.muestras} muestras. Se corrige en el .svc.` : "";
}

captura.on((ev) => {
  switch (ev.kind) {
    case "version": case "status": pintarCabecera(); break;
    case "low_battery": avisar(`Batería baja en el bolígrafo: ${ev.battery} %. Cárgalo cuando termines.`, true); break;
    case "shutdown": avisar("El bolígrafo se ha apagado.", true); break;
    case "cambio_tarea":
      if (ev.cerrada) { ultima = ev.cerrada; guardarTarea(ev.cerrada).then(pintarTodo); }
      if (repro.activo) ev.nueva.reproduccion = { fichero: repro.nombre, velocidad: repro.velocidad };
      seleccion = ev.nueva.def.id;
      lienzo.resaltar = ev.nueva;
      avisar(`Página ${ev.pagina}: tarea «${ev.nueva.def.nombre}».`, false, "ok");
      pintarTodo();
      break;
    default: break;
  }
});

// ───────────── Participante y carpeta ─────────────
function participanteValido() {
  const inp = $("participante");
  const v = inp.value.trim();
  if (!RE_PARTICIPANTE.test(v)) {
    avisar("Escribe el código de participante (por ejemplo, P01): letras, números, - o _, nunca el nombre.", true);
    inp.classList.add("mal");
    inp.focus();
    return null;
  }
  inp.classList.remove("mal");
  return v;
}
// El código no se recuerda al recargar: así no se cuela el del participante anterior.
$("participante").oninput = () => {
  const v = $("participante").value.trim();
  $("participante").classList.toggle("mal", v !== "" && !RE_PARTICIPANTE.test(v));
  pintarTareas();
  pintarBarra();
};

async function prepararCarpeta() {
  if (!guardado.soportaCarpeta) return true;
  try {
    const ok = await guardado.asegurarPermiso();
    if (!ok) avisar("Sin permiso para escribir en la carpeta. Pulsa «Elegir carpeta».", true);
    return ok;
  } catch (e) {
    if (e?.name === "AbortError") avisar("Elige la carpeta donde guardar las tareas (se crea una subcarpeta por participante).", true);
    else avisar(`No se pudo usar la carpeta: ${e?.message || e}`, true);
    return false;
  } finally { pintarCarpeta(); }
}
$("btnCarpeta").onclick = async () => {
  try { await guardado.elegir(); } catch (e) { if (e?.name !== "AbortError") avisar(`No se pudo elegir la carpeta: ${e?.message || e}`, true); }
  pintarCarpeta();
};
function pintarCarpeta() {
  if (!guardado.soportaCarpeta) { $("carpetaTexto").textContent = "Descarga de ficheros"; return; }
  const t = $("carpetaTexto");
  if (guardado.dir) {
    const nombre = guardado.nombreCarpeta || "elegida";
    t.textContent = guardado.permiso ? `Carpeta: ${nombre}` : `Carpeta: ${nombre} (falta permiso: se pedirá al empezar)`;
    t.className = guardado.permiso ? "ayuda ok" : "ayuda";
    $("btnCarpeta").textContent = "Cambiar carpeta";
  } else {
    t.textContent = "Sin carpeta";
    t.className = "ayuda";
    $("btnCarpeta").textContent = "Elegir carpeta";
  }
}
guardado.recordar().then(pintarCarpeta);

// ───────────── Tareas ─────────────
function vecesHecha(id) {
  const p = $("participante").value.trim();
  return hechas.get(p)?.get(id) || 0;
}
function marcarHecha(T) {
  if (!hechas.has(T.participante)) hechas.set(T.participante, new Map());
  const m = hechas.get(T.participante);
  m.set(T.def.id, (m.get(T.def.id) || 0) + 1);
}
function guardarListaTareas() { LS.escribir("tareas", tareas.map(({ nombre, pagina }) => ({ nombre, pagina }))); }

function pintarTareas() {
  const ul = $("listaTareas");
  ul.replaceChildren();
  ul.classList.toggle("editando", editando);
  const activa = captura.tarea?.def.id;
  for (const t of tareas) {
    const li = document.createElement("li");
    if (editando) {
      const nombre = document.createElement("input");
      nombre.type = "text"; nombre.value = t.nombre; nombre.maxLength = 40; nombre.setAttribute("aria-label", "Nombre de la tarea");
      nombre.onchange = () => {
        const v = nombre.value.trim();
        if (!v) { nombre.value = t.nombre; return; }
        const i = tareas.indexOf(t);
        tareas[i] = { ...t, nombre: v };
        const sel = seleccion === t.id;
        tareas = normalizarTareas(tareas);
        if (sel) seleccion = tareas[i].id;
        guardarListaTareas(); pintarTareas(); pintarBarra();
      };
      const quitar = document.createElement("button");
      quitar.type = "button"; quitar.className = "secundario"; quitar.textContent = "Quitar";
      quitar.disabled = tareas.length <= 1 || activa === t.id;
      quitar.onclick = () => {
        tareas = tareas.filter((x) => x !== t);
        if (seleccion === t.id) seleccion = tareas[0].id;
        guardarListaTareas(); pintarTareas(); pintarBarra();
      };
      const fila = document.createElement("div");
      fila.className = "fila-pag";
      const pag = document.createElement("input");
      pag.type = "text"; pag.placeholder = "página Ncode"; pag.value = t.pagina || ""; pag.setAttribute("aria-label", "Página Ncode asociada");
      pag.onchange = () => {
        const v = pag.value.trim();
        if (v && !RE_PAGINA.test(v)) { avisar("La página Ncode va como sección.propietario.libreta.página, por ejemplo 3.27.551.12.", true); pag.value = t.pagina || ""; return; }
        t.pagina = v || null;
        guardarListaTareas(); pintarTareas();
      };
      const usar = document.createElement("button");
      usar.type = "button"; usar.className = "secundario"; usar.textContent = "Usar la actual";
      usar.disabled = !captura.pagina;
      usar.title = captura.pagina ? `Página ${captura.pagina}` : "Escribe algo en la hoja de esta tarea con el bolígrafo conectado";
      usar.onclick = () => {
        for (const x of tareas) if (x !== t && x.pagina === captura.pagina) x.pagina = null;
        t.pagina = captura.pagina;
        guardarListaTareas(); pintarTareas();
      };
      fila.append(pag, usar);
      li.append(nombre, quitar, fila);
    } else {
      const veces = vecesHecha(t.id);
      const est = document.createElement("span");
      est.className = "marca-estado";
      est.textContent = activa === t.id ? "●" : veces ? (veces > 1 ? `✓${veces}` : "✓") : "○";
      const nombre = document.createElement("span");
      nombre.className = "nombre"; nombre.textContent = t.nombre;
      li.append(est, nombre);
      if (t.pagina) { const p = document.createElement("span"); p.className = "pag"; p.textContent = t.pagina; li.append(p); }
      li.className = [activa === t.id && "en-curso", !activa && seleccion === t.id && "sel", veces && "hecha"].filter(Boolean).join(" ");
      li.onclick = () => { if (!captura.tarea) { seleccion = t.id; pintarTareas(); pintarBarra(); } };
    }
    ul.append(li);
  }
  $("edicionTareas").hidden = !editando;
  $("btnEditarTareas").textContent = editando ? "Hecho" : "Editar";
}
$("btnEditarTareas").onclick = () => { editando = !editando; pintarTareas(); };
$("formNuevaTarea").onsubmit = (e) => {
  e.preventDefault();
  const v = $("nuevaTarea").value.trim();
  if (!v) return;
  tareas = normalizarTareas([...tareas, { nombre: v, pagina: null }]);
  $("nuevaTarea").value = "";
  guardarListaTareas(); pintarTareas();
};
$("btnTareasPorDefecto").onclick = () => {
  if (!confirm("¿Volver a las tareas por defecto (frase, espiral, pentágonos, reloj, firma y libre)?")) return;
  tareas = normalizarTareas(TAREAS_POR_DEFECTO);
  seleccion = tareas[0].id;
  guardarListaTareas(); pintarTareas(); pintarBarra();
};
$("autoPagina").checked = !!ajustes.auto;
$("autoPagina").onchange = async () => {
  ajustes.auto = $("autoPagina").checked;
  LS.escribir("ajustes", ajustes);
  if (ajustes.auto) {
    if (!tareas.some((t) => t.pagina)) avisar("Asocia una página Ncode a cada tarea (pulsa «Editar» en Tareas) para que cambie sola.");
    await prepararCarpeta();
  }
};

function siguienteTarea(desde) {
  const i = tareas.findIndex((t) => t.id === desde);
  const sig = tareas.slice(i + 1).find((t) => !vecesHecha(t.id)) || tareas.find((t) => !vecesHecha(t.id));
  if (sig) seleccion = sig.id;
}

// ───────────── Empezar y terminar ─────────────
$("btnEmpezar").onclick = async () => {
  if (captura.tarea) return;
  const p = participanteValido();
  if (!p) return;
  const prueba = !boli.conectado && repro.estado !== "vacio";
  if (!boli.conectado && !prueba) { avisar("Conecta el bolígrafo antes de empezar (o carga una grabación en el modo de prueba).", true); return; }
  if (!(await prepararCarpeta())) return;
  if (captura.tarea) return;
  if (prueba && !repro.activo) { reloj = "virtual"; repro.empezar(Number($("velocidad").value) || 1); }
  const def = tareas.find((t) => t.id === seleccion) || tareas[0];
  const T = captura.empezarTarea(def, p);
  if (prueba) T.reproduccion = { fichero: repro.nombre, velocidad: repro.velocidad };
  lienzo.resaltar = T;
  $("aviso").hidden = true;
  pintarTodo();
};

$("btnTerminar").onclick = async () => {
  const T = captura.terminarTarea();
  if (!T) return;
  ultima = T;
  pintarTodo();
  await guardarTarea(T);
  siguienteTarea(T.def.id);
  pintarTodo();
};

async function guardarTarea(T, opciones = {}) {
  pendientes++;
  try {
    if (!T.trazos.some((s) => s.puntos.length)) {
      registrar({ titulo: `${T.def.nombre}: sin trazos, no se ha guardado nada.`, mal: true });
      return false;
    }
    const base = await guardado.baseLibre(T.participante, opciones.base || nombreBase(T.participante, T.def.id, T.inicio));
    const ex = exportarTarea(T, {
      base, unidadesPorMm: ajustes.unidadesMm, altoHojaMm: ajustes.altoHoja,
      extra: {
        aplicacion: { direccion: location.origin + location.pathname, navegador: navigator.userAgent },
        meta: { reproduccion: T.reproduccion ?? null, ajustes_enviados_al_boligrafo: boli.registro.slice() },
      },
    });
    const res = await guardado.guardar(T.participante, ex.ficheros);
    marcarHecha(T);
    const r = ex.resumen;
    const donde = res.modo === "carpeta" ? `guardado en ${res.donde}` : res.error ? `no se pudo escribir en la carpeta (${res.error.message || res.error}): descargado` : "descargado";
    registrar({ nombre: base, titulo: `.svc · .csv · .json — ${fmt(r.puntos)} puntos, ${r.trazos} trazos · ${donde}`,
      avisos: ex.meta.avisos, mal: !!res.error });
    if (res.error) avisar(`No se pudo escribir en la carpeta; los ficheros se han descargado. ${res.error.message || ""}`, true);
    return true;
  } catch (e) {
    console.error(e);
    registrar({ titulo: `${T.def.nombre}: error al guardar (${e?.message || e}).`, mal: true });
    avisar(`No se pudo guardar «${T.def.nombre}»: ${e?.message || e}`, true);
    return false;
  } finally {
    pendientes--;
    pintarBotones();
  }
}

function registrar({ nombre = null, titulo, avisos = [], mal = false }) {
  const ul = $("listaGuardado");
  if (ul.firstElementChild?.classList.contains("ayuda")) ul.replaceChildren();
  const li = document.createElement("li");
  if (nombre) { const n = document.createElement("span"); n.className = "nombre"; n.textContent = nombre; li.append(n, " "); }
  const t = document.createElement("span");
  t.textContent = titulo;
  if (mal) t.className = "mal";
  li.append(t);
  if (avisos.length) { const a = document.createElement("div"); a.className = "avisos"; a.textContent = avisos.join(" "); li.append(a); }
  ul.prepend(li);
  pintarBotones();
}

$("btnZip").onclick = () => guardado.descargarZip(`neo-captura_${sello(Date.now())}.zip`);

// ───────────── Memoria del bolígrafo ─────────────
$("btnMemoria").onclick = async () => {
  if (!boli.conectado || boli.ocupado) return;
  if (captura.tarea) { avisar("Termina la tarea en curso antes de descargar la memoria.", true); return; }
  const p = participanteValido();
  if (!p) return;
  if (!(await prepararCarpeta())) return;
  const barra = $("progresoMemoria");
  barra.hidden = false;
  barra.firstElementChild.style.width = "0%";
  $("btnMemoria").disabled = true;
  avisar("Descargando la memoria del bolígrafo… No lo desconectes.");
  try {
    const r = await boli.descargarMemoria(p, (x) => { barra.firstElementChild.style.width = `${Math.round(100 * x)}%`; });
    if (r.vacia) { avisar("La memoria del bolígrafo está vacía: no hay nada guardado sin conexión.", false, "ok"); return; }
    const T = r.tarea;
    ultima = T;
    const ok = await guardarTarea(T, { base: `${p}_memoria_${sello(T.inicio)}` });
    const n = T.trazos.length;
    if (!ok || !n) { avisar(n ? "No se pudo guardar la memoria: sigue en el bolígrafo." : "La memoria no devolvió trazos (sigue en el bolígrafo).", true); return; }
    if (confirm(`Se han guardado ${n} trazos de la memoria del bolígrafo.\n\n¿Borrarlos ahora del bolígrafo? Si no, la próxima descarga los volverá a traer.`)) {
      const borrada = await boli.borrarMemoria(r.notas);
      avisar(borrada ? `Memoria guardada (${n} trazos) y borrada del bolígrafo.` : "La memoria está guardada, pero el bolígrafo no confirmó el borrado.", !borrada, borrada ? "ok" : null);
    } else avisar(`Memoria guardada (${n} trazos). Sigue también en el bolígrafo.`, false, "ok");
  } catch (e) {
    avisar(e?.message || String(e), true);
  } finally {
    barra.hidden = true;
    pintarTodo();
  }
};

// ───────────── Ajustes ─────────────
$("unidadesMm").value = ajustes.unidadesMm;
$("altoHoja").value = ajustes.altoHoja;
$("hover").checked = !!ajustes.hover;
$("unidadesMm").onchange = () => {
  const v = Number($("unidadesMm").value);
  if (!(v > 0 && v <= 10000)) { $("unidadesMm").value = ajustes.unidadesMm; return; }
  ajustes.unidadesMm = v; LS.escribir("ajustes", ajustes);
};
$("altoHoja").onchange = () => {
  const v = Number($("altoHoja").value);
  if (!(v >= 10 && v <= 2000)) { $("altoHoja").value = ajustes.altoHoja; return; }
  ajustes.altoHoja = v; LS.escribir("ajustes", ajustes);
};
$("hover").onchange = async () => {
  ajustes.hover = $("hover").checked; LS.escribir("ajustes", ajustes);
  boli.hover = ajustes.hover;
  if (boli.conectado) await boli.cambiarAjuste("hover", ajustes.hover);
};

// ───────────── Modo de prueba ─────────────
function cargarGrabacion(texto, nombre) {
  const { paquetes, malas } = leerGrabacion(texto);
  if (!paquetes.length) { avisar(`«${nombre}» no tiene paquetes válidos (una línea JSON por notificación, con t y hex).`, true); return; }
  repro.cargar(paquetes, nombre);
  $("grabacionTexto").textContent = `${nombre}: ${fmt(paquetes.length)} paquetes, ${seg(repro.duracion)}${malas ? ` (${malas} líneas no válidas)` : ""}.`;
}
$("ficheroGrabacion").onchange = async () => {
  const f = $("ficheroGrabacion").files?.[0];
  if (!f) return;
  cargarGrabacion(await f.text(), f.name);
  $("ficheroGrabacion").value = "";
};
$("btnEjemplo").onclick = async () => {
  try {
    const r = await fetch("ejemplo/circulo_2026-12-03.ndjson");
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    cargarGrabacion(await r.text(), "circulo_2026-12-03.ndjson");
  } catch (e) { avisar(`No se pudo cargar el ejemplo: ${e.message}`, true); }
};
$("btnReproducir").onclick = () => {
  if (boli.estado !== "desconectado") { avisar("Desconecta el bolígrafo para usar el modo de prueba.", true); return; }
  if (captura.tarea && reloj !== "virtual") { avisar("Termina la tarea en curso antes de reproducir una grabación.", true); return; }
  reloj = "virtual";
  repro.empezar(Number($("velocidad").value) || 1);
};
$("btnParar").onclick = () => repro.parar();

function pintarPrueba() {
  const conBoli = boli.estado !== "desconectado";
  $("btnReproducir").disabled = repro.estado === "vacio" || repro.activo || conBoli;
  $("btnParar").disabled = !repro.activo;
  $("btnEjemplo").disabled = repro.activo;
  $("velocidad").disabled = repro.activo;
  $("progresoReproduccion").hidden = repro.estado === "vacio" || repro.estado === "listo";
  if (repro.estado === "terminado") $("grabacionTexto").textContent = `${repro.nombre}: reproducción terminada.`;
}

// ───────────── Medidas en directo ─────────────
function velocidadActual(s) {
  const P = s?.puntos;
  if (!P || P.length < 2) return null;
  const b = P.at(-1);
  for (let i = P.length - 2; i >= 0; i--) {
    if (b.tPen - P[i].tPen >= 60 || i === 0) {
      const dt = b.tPen - P[i].tPen;
      if (!(dt > 0)) return null;
      let d = 0;
      for (let k = i + 1; k < P.length; k++) d += Math.hypot(P[k].x - P[k - 1].x, P[k].y - P[k - 1].y);
      return (d * MM_POR_NCODE * 1000) / dt;
    }
  }
  return null;
}

function poner(id, texto) { const el = $(id); if (el.textContent !== texto) el.textContent = texto; }

function pintarMedidas() {
  const T = captura.tarea || ultima;
  const activa = !!captura.tarea;
  const ahora = captura.ahora();
  const r = T ? T.resumen() : null;
  if (activa) {
    const L = T.llegadas;
    let n = 0;
    for (let i = L.length - 1; i >= 0 && L[i] > ahora - 1000; i--) n++;
    poner("mPps", fmt(n));
  } else poner("mPps", "—");
  poner("mPpsDe", r?.puntos_por_s_apoyado ? `media ${fmt(r.puntos_por_s_apoyado)} con el bolígrafo apoyado` : "");
  const s = captura.trazo;
  const f = s?.puntos.at(-1)?.f ?? 0;
  const maxP = captura.boli.maxPresion || 852;
  poner("mPresion", activa || s ? `${f}` : "—");
  $("mPresionBarra").style.width = `${Math.min(100, (100 * f) / maxP).toFixed(1)}%`;
  const v = velocidadActual(s);
  poner("mVel", v != null ? `${fmt(v)} mm/s` : "—");
  poner("mVelDe", r?.velocidad_media_mm_s ? `media ${fmt(r.velocidad_media_mm_s)} mm/s en el papel` : "");
  const t = T ? T.tiempos() : null;
  poner("mApoyado", t ? seg(t.apoyado) : "—");
  poner("mLevantado", t ? seg(t.levantado) : "—");
  poner("mTrazos", T ? fmt(T.trazos.length) : "—");
  poner("mPuntos", r ? `${fmt(r.puntos)} puntos` : "");
  poner("mPagina", captura.pagina || "—");
  const asociada = captura.pagina ? tareas.find((x) => x.pagina === captura.pagina) : null;
  poner("mPaginaDe", asociada ? `tarea «${asociada.nombre}»` : "");
  poner("mImagenes", r ? fmt(r.errores_camara) : "—");
  poner("mImagenesDe", r?.img_total ? `${fmt((100 * (r.img_total - r.img_ok)) / r.img_total, 1)} % de ${fmt(r.img_total)} imágenes` : "");
  if (activa) {
    const sTot = Math.max(0, Math.floor((ahora - T.inicio) / 1000));
    poner("crono", `${Math.floor(sTot / 60)}:${String(sTot % 60).padStart(2, "0")}`);
  } else poner("crono", "");
  $("fueraTarea").hidden = !(!activa && captura.fuera.puntos > 0 && ahora - captura.fuera.ultimo < 4000);
  if (repro.estado !== "vacio") $("progresoReproduccion").firstElementChild.style.width = `${(100 * repro.progreso).toFixed(1)}%`;
}

function pintarBarra() {
  const T = captura.tarea;
  const def = T?.def ?? tareas.find((t) => t.id === seleccion);
  poner("tareaNombre", def ? def.nombre : "—");
  let estado = "";
  if (T) estado = `En curso · ${T.participante}${T.reproduccion ? " · modo de prueba" : ""}`;
  else if (def) { const n = vecesHecha(def.id); estado = n ? `Hecha ${n === 1 ? "una vez" : `${n} veces`}: si se repite, se guarda aparte` : "Pendiente"; }
  poner("tareaEstado", estado);
}

function pintarBotones() {
  const activa = !!captura.tarea;
  $("btnEmpezar").disabled = activa;
  $("btnTerminar").disabled = !activa;
  $("participante").disabled = activa;
  $("btnMemoria").disabled = !boli.conectado || activa || boli.ocupado;
  $("btnZip").disabled = guardado.sesion.length === 0;
}

function pintarTodo() { pintarTareas(); pintarBarra(); pintarBotones(); pintarConexion(); pintarPrueba(); pintarMedidas(); }

setInterval(pintarMedidas, 250);
addEventListener("beforeunload", (e) => {
  if (captura.tarea || pendientes > 0) { e.preventDefault(); e.returnValue = ""; }
});
document.querySelector(".marca").title = `Neo Captura ${VERSION_APP}`;
pintarTodo();
pintarMedidas();

// Para las pruebas automáticas (no se usa en la interfaz).
window.__neoCaptura = { captura, guardado, repro, boli, version: VERSION_APP };
