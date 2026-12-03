// Neo Captura: conecta el Neo smartpen M1+ por Web Bluetooth y guarda lo escrito en formato .svc
// (primera línea: número de filas; después «x y t estado azimut altitud presión», enteros).
// Los datos salen de las notificaciones Bluetooth en bruto; el SDK de NeoLAB solo se usa para conectar,
// porque pierde el primer punto de cada trazo.

export const UNIDADES_POR_MM = 200;               // las que supone SVC ANALYTICS por defecto
export const MM_POR_NCODE = (8 * 7 / 600) * 25.4; // 2,370667 mm por unidad Ncode (constante del SDK)
export const ANCHO_HOJA_MM = 216.0;               // página del patrón Ncode de las libretas (PDF de NeoLAB,
export const ALTO_HOJA_MM = 280.0;                // 612,28 × 793,70 pt); la Y del .svc crece hacia arriba
const FILTROS = [{ services: [0x19f1] }, { services: ["4f99f138-9d53-5bfa-9e50-b147491afe68"] }];

// ---------- Protocolo del bolígrafo ----------
const u16 = (d, i) => d[i] | (d[i + 1] << 8);
const u32 = (d, i) => (d[i] | (d[i + 1] << 8) | (d[i + 2] << 16) | (d[i + 3] << 24)) >>> 0;
const u64 = (d, i) => u32(d, i) + u32(d, i + 4) * 4294967296;

// Tramas C0 … C1 con escape 7D. Una notificación puede traer media trama o varias.
export function crearLector(alEvento) {
  let buf = null, esc = false;
  return (bytes, llegada) => {
    for (const b of bytes) {
      if (b === 0xc0) { buf = []; esc = false; }
      else if (buf === null) continue;
      else if (b === 0xc1) { if (buf.length >= 3) descodificar(buf, llegada, alEvento); buf = null; }
      else if (b === 0x7d && !esc) esc = true;
      else { buf.push(esc ? b ^ 0x20 : b); esc = false; }
    }
  };
}

function descodificar(raw, llegada, alEvento) {
  const cmd = raw[0];
  const conResultado = cmd >> 4 !== 6 && cmd !== 115 && cmd !== 36 && cmd !== 50;
  const d = raw.slice(conResultado ? 4 : 3);
  if (cmd === 0x69) alEvento({ tipo: "bajada", tBoli: u64(d, 1), llegada });
  else if (cmd === 0x6a) alEvento({ tipo: "subida", tBoli: u64(d, 1), llegada });
  else if (cmd === 0x6c) alEvento({ tipo: "punto", dt: d[1], p: u16(d, 2), x: (u16(d, 4) * 100 + d[8]) / 100, y: (u16(d, 6) * 100 + d[9]) / 100,
    tx: d[10], ty: d[11], giro: u16(d, 12) });
  else if (cmd === 0x6d) alEvento({ tipo: "error", dt: d[1] }); // imagen sin leer: también avanza el reloj
}

// ---------- Captura ----------
// Hora de cada punto = hora de bajada + incrementos. El desfase del reloj del bolígrafo respecto al
// ordenador es el máximo de (hora del bolígrafo − llegada) en bajadas y subidas.
export function crearCaptura(alPunto = () => {}) {
  const c = { trazos: [], grabando: false, desfase: -Infinity, actual: null, tBoli: null };
  c.evento = (ev) => {
    if (ev.tipo === "bajada" || ev.tipo === "subida") c.desfase = Math.max(c.desfase, ev.tBoli - ev.llegada);
    if (ev.tipo === "bajada") {
      c.tBoli = ev.tBoli;
      c.actual = { tBajada: ev.tBoli, tSubida: null, puntos: [] };
      if (c.grabando) c.trazos.push(c.actual);
    } else if (ev.tipo === "punto" || ev.tipo === "error") {
      if (c.tBoli !== null) c.tBoli += ev.dt;
      if (ev.tipo === "punto" && c.actual) {
        const q = { x: ev.x, y: ev.y, p: ev.p, t: c.tBoli, tx: ev.tx, ty: ev.ty, giro: ev.giro };
        c.actual.puntos.push(q);
        alPunto(q, c.actual.puntos.length === 1);
      }
    } else if (ev.tipo === "subida" && c.actual) {
      c.actual.tSubida = ev.tBoli;
      c.actual = null;
    }
  };
  return c;
}

// ---------- Formato .svc ----------
// Una fila por punto (estado 1). Entre trazos, una fila en el aire (estado 0) al levantar y otra justo
// antes de apoyar, para que se pueda calcular el tiempo en el aire. t en ms desde las 00:00 locales.
export function generarSvc(trazos, desfase, { unidadesPorMm = UNIDADES_POR_MM, altoMm = ALTO_HOJA_MM } = {}) {
  const T = trazos.filter((tr) => tr.puntos.length);
  if (!T.length) return "0\n";
  const d0 = new Date(T[0].puntos[0].t - desfase);
  const medianoche = new Date(d0.getFullYear(), d0.getMonth(), d0.getDate()).getTime();
  const filas = [];
  let tPrevio = 0;
  const fila = (q, tBoli, estado) => {
    const t = Math.max(Math.round(tBoli - desfase - medianoche), tPrevio);
    tPrevio = t;
    const x = Math.round(q.x * MM_POR_NCODE * unidadesPorMm);
    const y = Math.round((altoMm - q.y * MM_POR_NCODE) * unidadesPorMm);
    filas.push(`${x} ${y} ${t} ${estado} 0 0 ${estado ? q.p : 0}`);
  };
  T.forEach((tr, i) => {
    const a = tr.puntos[0], z = tr.puntos.at(-1);
    if (i > 0) fila(a, tr.tBajada, 0);
    for (const q of tr.puntos) fila(q, q.t, 1);
    if (i < T.length - 1) fila(z, tr.tSubida ?? z.t, 0);
  });
  return `${filas.length}\n${filas.join("\n")}\n`;
}

// CSV con los datos en bruto del bolígrafo: un punto por fila, sin convertir.
export function generarCsv(trazos, desfase) {
  const filas = ["trazo,x_ncode,y_ncode,presion,t_boli_ms,t_ordenador_ms,inclinacion_x,inclinacion_y,giro"];
  trazos.forEach((tr, i) => {
    for (const q of tr.puntos) filas.push([i + 1, q.x, q.y, q.p, q.t, Math.round(q.t - desfase), q.tx, q.ty, q.giro].join(","));
  });
  return filas.join("\n") + "\n";
}

export function generarJson(trazos, desfase, fichero) {
  return JSON.stringify({
    aplicacion: "Neo Captura 1.0", fichero, guardado: new Date().toISOString(),
    trazos: trazos.filter((tr) => tr.puntos.length).length,
    puntos: trazos.reduce((n, tr) => n + tr.puntos.length, 0),
    desfase_reloj_boligrafo_ms: Number.isFinite(desfase) ? Math.round(desfase) : null,
    svc: { unidades_por_mm: UNIDADES_POR_MM, mm_por_unidad_ncode: MM_POR_NCODE, hoja_mm: [ANCHO_HOJA_MM, ALTO_HOJA_MM],
      t: "ms desde las 00:00 locales, hora del ordenador", y: "crece hacia arriba", presion: "valor bruto (máximo 852)",
      azimut_altitud: "0 (el bolígrafo no los da en grados)", estado_0: "una fila al levantar y otra antes de apoyar" },
  }, null, 2) + "\n";
}
// ---------- Interfaz ----------
if (typeof document !== "undefined") iniciar();

function iniciar() {
  const $ = (id) => document.getElementById(id);
  const ctx = $("lienzo").getContext("2d");
  const escala = $("lienzo").width / ANCHO_HOJA_MM; // px por mm de la página
  const aviso = (texto = "") => { $("aviso").textContent = texto; };
  let sdk = null, conectado = false, probada = false, previo = null, puntos = 0, sello = "", pendiente = false;

  const captura = crearCaptura((q, primero) => {
    const p = { x: q.x * MM_POR_NCODE * escala, y: q.y * MM_POR_NCODE * escala };
    if (!primero && previo) {
      ctx.lineWidth = (0.25 + q.p / 1000) * escala;
      ctx.beginPath(); ctx.moveTo(previo.x, previo.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    }
    previo = p;
    if (captura.grabando) { puntos++; pendiente = true; pintar(); }
  });
  const lector = crearLector(captura.evento);
  escucharCrudo(lector);
  globalThis.neoPaquete = lector; // para probar sin bolígrafo: neoPaquete(bytes, horaDeLlegada)

  function pintar() {
    const texto = !conectado ? (captura.grabando ? "Bolígrafo desconectado · grabación abierta" : "Sin conectar")
      : captura.grabando ? "Bolígrafo conectado · grabando" : "Bolígrafo conectado · en pausa";
    $("estado").textContent = texto;
    $("estado").className = `estado ${conectado ? (captura.grabando ? "grabando" : "conectado") : ""}`;
    $("puntos").textContent = puntos ? `${puntos.toLocaleString("es-ES")} puntos` : "";
    $("conectar").hidden = conectado;
    $("alternar").textContent = captura.grabando ? "Parar" : "Empezar";
    $("alternar").disabled = !conectado && !captura.grabando;
    for (const id of ["svc", "csv", "json"]) $(id).disabled = !puntos;
  }

  function empezar() {
    if (pendiente && !confirm("La grabación actual no se ha guardado en .svc. ¿Borrarla y empezar una nueva?")) return;
    pendiente = false;
    captura.trazos = [];
    captura.grabando = true;
    puntos = 0;
    const d = new Date(), z = (n) => String(n).padStart(2, "0"); // hora local en el nombre del fichero
    sello = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
    ctx.clearRect(0, 0, $("lienzo").width, $("lienzo").height);
    aviso();
    pintar();
  }

  if (!navigator.bluetooth) aviso("Este navegador no puede conectar con el bolígrafo. Abre la aplicación en Google Chrome, en un ordenador.");

  $("conectar").onclick = async () => {
    if (!navigator.bluetooth) return;
    try {
      sdk ??= await import("./vendor/web_pen_sdk/web_pen_sdk.js");
      sdk.PenHelper.debugMode?.(false);
      const dispositivo = await navigator.bluetooth.requestDevice({ filters: FILTROS });
      aviso("Conectando…");
      probada = false;
      sdk.PenHelper.dotCallback = () => {};
      sdk.PenHelper.messageCallback = (_mac, tipo) => mensaje(tipo, dispositivo);
      sdk.PenHelper.connectDevice(dispositivo);
    } catch (e) {
      if (e?.name !== "NotFoundError") aviso(`No se pudo conectar: ${e?.message || e}`);
    }
  };

  function mensaje(tipo, dispositivo) {
    const boli = sdk.PenHelper.pens.find((p) => p.device === dispositivo) || sdk.PenHelper.pens.at(-1);
    if (tipo === 1) { // autorizado: se graba desde ya
      conectado = true;
      try { boli.mClientV2.ReqSetupDownSampling(false); } catch { /* sin cambio */ }
      aviso();
      if (!captura.grabando && !pendiente) empezar();
      else if (!captura.grabando) aviso("Hay una grabación sin guardar: guárdala o pulsa «Empezar» para una nueva.");
    } else if (tipo === 2) { // pide contraseña: se prueba 0000 una sola vez
      if (!probada) { probada = true; boli?.InputPassword?.("0000"); }
      else aviso("El bolígrafo tiene contraseña. Quítala con la aplicación Neo Studio y vuelve a conectar.");
    } else if (tipo === 4) { // desconectado
      conectado = false;
      aviso("Se ha perdido la conexión. Pulsa «Conectar bolígrafo» y vuelve a elegirlo en la lista.");
    }
    pintar();
  }

  $("alternar").onclick = () => {
    if (captura.grabando) { captura.grabando = false; pintar(); }
    else empezar();
  };
  $("svc").onclick = async () => { if (await descargar(`neo_${sello}.svc`, generarSvc(captura.trazos, captura.desfase))) pendiente = false; };
  $("csv").onclick = () => descargar(`neo_${sello}.csv`, generarCsv(captura.trazos, captura.desfase));
  $("json").onclick = () => descargar(`neo_${sello}.json`, generarJson(captura.trazos, captura.desfase, `neo_${sello}.svc`));

  addEventListener("beforeunload", (e) => { if (pendiente) e.preventDefault(); });
  pintar();
}

// Abre el diálogo de «Guardar como» del sistema (Chrome); si no existe, descarga normal.
async function descargar(nombre, texto) {
  if (globalThis.showSaveFilePicker) {
    try {
      const ext = nombre.split(".").pop();
      const fichero = await showSaveFilePicker({ suggestedName: nombre, types: [{ description: `Fichero .${ext}`, accept: { "text/plain": [`.${ext}`] } }] });
      const w = await fichero.createWritable();
      await w.write(texto);
      await w.close();
      return true;
    } catch (e) { if (e?.name !== "AbortError") alert(`No se pudo guardar: ${e?.message || e}`); return false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([texto], { type: "text/plain" }));
  a.download = nombre;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return true;
}

// Copia cada notificación Bluetooth antes de que la reciba el SDK. Si el SDK se vuelve a suscribir
// a la misma característica (reconexión), se quita la escucha anterior.
function escucharCrudo(alPaquete) {
  const P = globalThis.BluetoothRemoteGATTCharacteristic?.prototype;
  if (!P) return;
  const anadir = P.addEventListener, quitar = P.removeEventListener, previas = new WeakMap();
  P.addEventListener = function (tipo, fn, opciones) {
    if (tipo !== "characteristicvaluechanged") return anadir.call(this, tipo, fn, opciones);
    if (previas.has(this)) quitar.call(this, tipo, previas.get(this));
    const envuelta = function (ev) {
      const v = ev.target.value;
      alPaquete(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)), Date.now());
      return fn.call(this, ev);
    };
    previas.set(this, envuelta);
    return anadir.call(this, tipo, envuelta, opciones);
  };
}
