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
  else if (cmd === 0x6d) alEvento({ tipo: "error", dt: d[1], p: u16(d, 2) }); // imagen sin leer: avanza el reloj y trae la presión
  else if (cmd === 0x6b) alEvento({ tipo: "pagina", pagina: `${d[4]}.${d[1] | (d[2] << 8) | (d[3] << 16)}.${u32(d, 5)}.${u32(d, 9)}` });
  else if (cmd === 0x84) alEvento({ tipo: "estado", tBoli: u64(d, 3), llegada, // respuesta de estado: hora y ajustes
    memoriaUsada: d[15], guardadoSinConexion: d[21] === 1, downSampling: d[24] === 1 });
  else if (cmd === 0xa3) alEvento({ tipo: "memoriaAnunciada", trazos: u32(d, 0) }); // trazos que el bolígrafo va a enviar
  else if (cmd === 0x24) alEvento({ tipo: "memoria", comprimido: d[2] === 1, trazos: u16(d, 16),
    libreta: `${d[11]}.${d[8] | (d[9] << 8) | (d[10] << 16)}.${u32(d, 12)}`,
    datos: Uint8Array.from(d.slice(18, 18 + (d[2] === 1 ? u16(d, 5) : u16(d, 3)))) });
}

// Memoria sin conexión: bloques (zlib) con trazos completos: página, bajada, subida y puntos con su incremento.
export async function leerMemoria(bloques) {
  const trazos = [];
  for (const b of bloques) {
    const d = !b.comprimido ? b.datos : new Uint8Array(await new Response(
      new Blob([b.datos]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    let i = 0;
    for (let s = 0; s < b.trazos && i + 27 <= d.length; s++) {
      const tr = { pagina: `${b.libreta}.${u32(d, i)}`, tBajada: u64(d, i + 4), tSubida: u64(d, i + 12), puntos: [], errores: [] };
      const n = u16(d, i + 25);
      let t = tr.tBajada;
      i += 27;
      for (let j = 0; j < n && i + 16 <= d.length; j++, i += 16) {
        t += d[i];
        tr.puntos.push({ x: (u16(d, i + 3) * 100 + d[i + 7]) / 100, y: (u16(d, i + 5) * 100 + d[i + 8]) / 100,
          p: u16(d, i + 1), t, tx: d[i + 9], ty: d[i + 10], giro: u16(d, i + 11) });
      }
      trazos.push(tr);
    }
  }
  return trazos.sort((a, b) => a.tBajada - b.tBajada);
}

// ---------- Captura ----------
// Hora de cada punto = hora de bajada + incrementos. El desfase del reloj del bolígrafo respecto al
// ordenador es el máximo de (hora del bolígrafo − llegada) en bajadas y subidas.
export function crearCaptura(alPunto = () => {}) {
  const c = { trazos: [], desfase: -Infinity, actual: null, tBoli: null, pagina: null, bloques: [] };
  c.evento = (ev) => {
    if (ev.llegada !== undefined) c.desfase = Math.max(c.desfase, ev.tBoli - ev.llegada);
    if (ev.tipo === "memoria") c.bloques.push(ev);
    if (ev.tipo === "memoriaAnunciada") c.anunciados = (c.anunciados ?? 0) + ev.trazos;
    if (ev.tipo === "estado") c.estadoBoli = ev;
    if (ev.tipo === "pagina") { c.pagina = ev.pagina; if (c.actual) c.actual.pagina = ev.pagina; }
    if (ev.tipo === "bajada") {
      c.tBoli = ev.tBoli;
      c.actual = { tBajada: ev.tBoli, tSubida: null, pagina: c.pagina, puntos: [], errores: [] };
      c.trazos.push(c.actual);
    } else if (ev.tipo === "punto" || ev.tipo === "error") {
      if (c.tBoli !== null) c.tBoli += ev.dt;
      if (ev.tipo === "error" && c.actual) c.actual.errores.push({ t: c.tBoli, p: ev.p }); // presión sin posición
      if (ev.tipo === "punto" && c.actual) {
        const q = { x: ev.x, y: ev.y, p: ev.p, t: c.tBoli, tx: ev.tx, ty: ev.ty, giro: ev.giro };
        c.actual.puntos.push(q);
        alPunto(q, c.actual.puntos.length === 1, c.actual);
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

// CSV con los datos en bruto del bolígrafo: un punto por fila, sin convertir. Las tramas en las que la cámara no leyó
// el patrón van en orden de hora con su presión, y x, y e inclinación vacías.
export function generarCsv(trazos, desfase) {
  const filas = ["trazo,pagina,x_ncode,y_ncode,presion,t_boli_ms,t_ordenador_ms,inclinacion_x,inclinacion_y,giro"];
  trazos.forEach((tr, i) => {
    for (const q of [...tr.puntos, ...tr.errores].sort((a, b) => a.t - b.t))
      filas.push([i + 1, tr.pagina ?? "", q.x, q.y, q.p, q.t, Math.round(q.t - desfase), q.tx, q.ty, q.giro].join(","));
  });
  return filas.join("\n") + "\n";
}

export function generarJson(trazos, desfase, fichero) {
  return JSON.stringify({
    aplicacion: "Neo Captura 1.1", fichero, guardado: new Date().toISOString(),
    trazos: trazos.filter((tr) => tr.puntos.length).length,
    puntos: trazos.reduce((n, tr) => n + tr.puntos.length, 0),
    paginas: Object.values(Object.groupBy(trazos.filter((tr) => tr.puntos.length), (tr) => tr.pagina ?? "?"))
      .map((ts) => ({ id: ts[0].pagina, trazos: ts.length, puntos: ts.reduce((n, tr) => n + tr.puntos.length, 0) })),
    desfase_reloj_boligrafo_ms: Number.isFinite(desfase) ? Math.round(desfase) : null,
    svc: { unidades_por_mm: UNIDADES_POR_MM, mm_por_unidad_ncode: MM_POR_NCODE, hoja_mm: [ANCHO_HOJA_MM, ALTO_HOJA_MM],
      t: "ms desde las 00:00 locales, hora del ordenador", y: "crece hacia arriba", presion: "valor bruto (máximo 852)",
      azimut_altitud: "0 (el bolígrafo no los da en grados)", estado_0: "una fila al levantar y otra antes de apoyar" },
  }, null, 2) + "\n";
}

// ---------- Balanza (Web Serial) ----------
// Líneas de texto terminadas en CR, LF o CRLF; el peso es el primer número con signo (coma o punto decimal) seguido
// de «g» (no kg ni mg; la «S» de estable de Gram puede ir detrás). Se quita el bit alto por las balanzas a 7E1.
// Devuelve las líneas completas y el resto sin terminar, que se antepone al siguiente trozo.
export function leerBalanza(resto, bytes) {
  const lineas = (resto + String.fromCharCode(...bytes.map((b) => b & 0x7f))).split(/\r\n|\r|\n/);
  return { resto: lineas.pop(), lecturas: lineas.filter((l) => l.trim()).map((linea) => {
    const numero = linea.match(/([-+]?\s*\d+(?:[.,]\d+)?)\s*g/i)?.[1].replace(/\s/g, "");
    return { gramos: numero ? Number(numero.replace(",", ".")) : null, numero, linea };
  }) };
}

export function generarCsvBalanza(lecturas) {
  return ["t_ordenador_ms,gramos,linea", ...lecturas.map((l) => `${l.t},${l.gramos ?? ""},"${l.linea.replaceAll('"', '""')}"`)].join("\n") + "\n";
}
// ---------- Interfaz ----------
if (typeof document !== "undefined") iniciar();

function iniciar() {
  const $ = (id) => document.getElementById(id);
  const ctx = $("lienzo").getContext("2d");
  const escala = $("lienzo").width / ANCHO_HOJA_MM; // px por mm de la página
  const aviso = (texto = "", error = false) => { $("aviso").textContent = texto; $("aviso").className = error ? "error" : ""; };
  const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.info("Neo Captura:", ...a);
  const clave = (tr) => `${tr.pagina}|${tr.tBajada}`;
  const nuevoSello = (d = new Date(), z = (n) => String(n).padStart(2, "0")) => // hora local en el nombre del fichero
    `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
  let sdk = null, pluma = null, conectado = false, conexion = 0, intento = 0, probada = false;
  let fase = "Sin conectar", ocupado = "", vista = null, previo = null;
  let memoria = null; // libretas descargadas de la memoria: se borran del bolígrafo al guardar el _puntos.csv
  let puerto = null, lectorSerie = null, lecturas = []; // balanza
  let nombre = null, csvHasta = 0, balanzaHasta = 0; // nombre de esta grabación y datos ya bajados en _puntos.csv y _balanza.csv
  let muestras = []; // lo que ha llegado del bolígrafo en los últimos 10 s (el intervalo más largo), para la tabla
  // Trazos ya guardados (también entre sesiones): si vuelven a llegar de la memoria, no se repiten.
  const guardados = new Set(JSON.parse(localStorage.getItem("neoCapturaGuardados") || "[]"));

  const dibujar = (q, primero) => {
    const p = { x: q.x * MM_POR_NCODE * escala, y: q.y * MM_POR_NCODE * escala };
    if (!primero && previo) {
      ctx.lineWidth = (0.25 + q.p / 1000) * escala;
      ctx.beginPath(); ctx.moveTo(previo.x, previo.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    }
    previo = p;
  };
  const captura = crearCaptura((q, primero, tr) => {
    if (tr.pagina !== vista) verPagina(tr.pagina); // al cambiar de página, el visor la sigue
    else { dibujar(q, primero); pintar(); }
  });
  const trazos = () => captura.trazos.filter((tr) => tr.puntos.length);
  const paginas = () => [...new Set(trazos().map((tr) => tr.pagina))];
  const nBoli = () => captura.trazos.reduce((s, tr) => s + tr.puntos.length + tr.errores.length, 0);
  const sinGuardar = () => nBoli() > csvHasta || lecturas.length > balanzaHasta;
  function verPagina(p) {
    vista = p;
    ctx.clearRect(0, 0, $("lienzo").width, $("lienzo").height);
    for (const tr of captura.trazos) if (tr.pagina === p) tr.puntos.forEach((q, i) => dibujar(q, i === 0));
    pintar();
  }
  const pasarPagina = (paso) => { const ps = paginas(); verPagina(ps[(ps.indexOf(vista) + paso + ps.length) % ps.length]); };
  function vaciar() { // con el bolígrafo apoyado, el resto del trazo sigue en la grabación nueva
    captura.trazos = captura.actual ? [captura.actual = { ...captura.actual, puntos: [], errores: [] }] : [];
    lecturas = [];
    nombre = null;
    csvHasta = balanzaHasta = 0;
    vista = null;
    ctx.clearRect(0, 0, $("lienzo").width, $("lienzo").height);
    pintar();
  }
  function pintar() {
    const ts = trazos(), n = ts.reduce((s, tr) => s + tr.puntos.length, 0), ps = paginas();
    $("estado").textContent = ocupado || fase;
    $("estado").className = `estado ${conectado ? "conectado" : ""}`;
    $("lienzo").title = n ? `${n} puntos` : ""; // sin texto en pantalla: solo al pasar el ratón
    $("conectar").hidden = conectado;
    $("guardar").disabled = $("descartar").disabled = !(nBoli() || lecturas.length) || !!ocupado;
    $("balanza").textContent = puerto ? "Desconectar balanza" : "Conectar balanza";
    $("baudios").disabled = !!puerto;
    $("paginas").hidden = ps.length < 2;
    $("pagina").textContent = `Página ${String(vista ?? "?").split(".").pop()} · ${ps.indexOf(vista) + 1} de ${ps.length}`;
  }

  let espera = null; // respuesta del bolígrafo que se está esperando
  const esperar = (pred, accion, ms) => new Promise((ok) => {
    const fin = (v) => { clearTimeout(t); espera = null; ok(v); };
    const t = setTimeout(() => fin(null), ms);
    espera = { pred, fin };
    try { accion(); } catch (e) { console.warn("Neo Captura: orden fallida", e); fin(null); }
  });
  const lector = crearLector((ev) => {
    captura.evento(ev);
    if (ev.tipo === "punto" || ev.tipo === "error") muestras.push({ ...ev, t: Date.now() });
  });

  // Tabla en vivo: media, mínimo y máximo del intervalo elegido, 2 veces por segundo; de la balanza, la última lectura.
  for (let s = 1; s <= 10; s++) $("intervalo").add(new Option(`${s} s`, s));
  function pintarTabla() {
    const filas = $("tabla").tBodies[0].rows, ul = lecturas.at(-1), s = Number($("intervalo").value);
    muestras = muestras.filter((m) => m.t >= Date.now() - 10000);
    const ventana = muestras.filter((m) => m.t >= Date.now() - s * 1000), con = ventana.filter((m) => m.tipo === "punto");
    const fila = (i, xs) => [...filas[i].cells].slice(1).forEach((c, k) => {
      c.textContent = xs.length ? Math.round([xs.reduce((a, b) => a + b, 0) / xs.length, Math.min(...xs), Math.max(...xs)][k]) : "—";
    });
    fila(0, ventana.map((m) => m.p));
    for (const [i, k] of [[1, "tx"], [2, "ty"], [3, "giro"]]) fila(i, con.map((m) => m[k]));
    filas[4].cells[1].textContent = ventana.length ? Math.round(con.length / s) : "—"; // por segundo
    filas[5].hidden = !puerto;
    filas[5].cells[1].textContent = ul ? ul.numero ?? ul.linea.trim() : "—";
    $("estadoVivo").textContent = !ventana.length ? "Sin datos del bolígrafo en el intervalo."
      : con.length < ventana.length ? `${Math.round((ventana.length - con.length) / s)} tramas/s sin posición (la presión sí llega).` : "";
    pintar();
  }
  setInterval(pintarTabla, 500);
  escucharCrudo(lector);
  globalThis.neoPaquete = lector; // para probar sin bolígrafo: neoPaquete(bytes, horaDeLlegada)

  const linux = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) && /Chrome\//.test(navigator.userAgent);
  if (!navigator.serial) $("bascula").hidden = true;
  if (!navigator.bluetooth) aviso(linux ? "En Linux, Chrome trae el Bluetooth desactivado: abre chrome://flags/#enable-web-bluetooth, ponlo en «Enabled» y reinicia Chrome."
    : "Este navegador no puede conectar con el bolígrafo. Abre la aplicación en Google Chrome, en un ordenador.", true);

  $("conectar").onclick = async () => {
    if (!navigator.bluetooth) return;
    try {
      const disponible = await navigator.bluetooth.getAvailability?.().catch(() => true);
      if (disponible === false) return aviso("Este ordenador no tiene Bluetooth o Chrome no lo detecta.", true);
      sdk ??= globalThis.neoSdk ?? await import("./vendor/web_pen_sdk/web_pen_sdk.js"); // neoSdk: bolígrafo simulado de las pruebas
      sdk.PenHelper.debugMode?.(new URLSearchParams(location.search).has("registro"));
      const dispositivo = await navigator.bluetooth.requestDevice({ filters: FILTROS });
      const este = ++intento;
      log("conectando con", dispositivo.name, dispositivo.id, "gatt conectado:", dispositivo.gatt?.connected);
      // Un intento anterior puede seguir colgado (connect() sin respuesta, y el SDK espera sin límite):
      // disconnect() lo cancela. Se hace siempre, como al recargar la página.
      dispositivo.gatt?.disconnect();
      await pausa(500);
      fase = "Conectando…"; aviso(); pintar();
      probada = false;
      sdk.PenHelper.dotCallback = () => {};
      sdk.PenHelper.messageCallback = (_mac, tipo, args) => mensaje(tipo, dispositivo, args);
      sdk.PenHelper.pens = sdk.PenHelper.pens.filter((p) => p.device !== dispositivo && p.device?.gatt?.connected);
      sdk.PenHelper.connectingQueue = [];
      sdk.PenHelper.connectDevice(dispositivo);
      setTimeout(() => { // sin respuesta en 15 s: se corta para poder volver a intentarlo sin recargar
        if (este !== intento || conectado) return;
        log("sin respuesta en 15 s; gatt conectado:", dispositivo.gatt?.connected);
        dispositivo.gatt?.disconnect();
        fase = "Sin conectar"; pintar();
        aviso("No se ha podido conectar. Pon y quita la tapa del bolígrafo y vuelve a pulsar «Conectar bolígrafo».", true);
      }, 15000);
    } catch (e) {
      if (/adapter/i.test(e?.message)) aviso("Google Chrome no puede usar el Bluetooth: actívalo en el ordenador (en Mac, permite a Google Chrome usarlo en Ajustes del Sistema › Privacidad y seguridad › Bluetooth).", true);
      else if (e?.name === "NotAllowedError" || e?.name === "SecurityError") aviso("Google Chrome no puede usar el Bluetooth: comprueba que está activado (en Mac, permitido para Google Chrome en Ajustes del Sistema › Privacidad y seguridad › Bluetooth).", true);
      else if (e?.name !== "NotFoundError") aviso(`No se pudo conectar: ${e?.message || e}`, true);
    }
  };

  function mensaje(tipo, dispositivo, args) {
    if (tipo !== 51) log("mensaje del bolígrafo", tipo); // 51: progreso de la descarga
    if (espera?.pred(tipo, args)) espera.fin(args ?? true);
    const boli = sdk.PenHelper.pens.find((p) => p.device === dispositivo) || sdk.PenHelper.pens.at(-1);
    if (tipo === 1) { // autorizado
      conectado = true;
      conexion++;
      pluma = boli;
      fase = "Bolígrafo conectado";
      aviso();
      preparar(boli);
    } else if (tipo === 2) { // pide contraseña: se prueba 0000 una sola vez
      if (!probada) { probada = true; boli?.InputPassword?.("0000"); }
      else aviso("El bolígrafo tiene contraseña. Quítala con la aplicación Neo Studio y vuelve a conectar.", true);
    } else if (tipo === 4) { // desconectado (también al cortar un intento colgado: entonces no se avisa)
      espera?.fin(null);
      if (!conectado) return pintar();
      conectado = false;
      fase = "Sin conectar";
      ocupado = "";
      aviso("Se ha perdido la conexión. Lo que se escriba mientras tanto queda en la memoria del bolígrafo y se descargará al volver a pulsar «Conectar bolígrafo».", true);
    }
    pintar();
  }

  // Ajustes de uno en uno (el bolígrafo atiende una orden cada vez), comprobación en su estado y descarga de la memoria.
  async function preparar(boli) {
    const esta = conexion;
    ocupado = "Preparando el bolígrafo…"; pintar();
    captura.estadoBoli = null;
    for (const orden of [() => boli.mClientV2.ReqSetupDownSampling(false), () => boli.SetOfflineDataEnable(true), () => boli.RequestPenStatus()]) {
      try { orden(); } catch (e) { console.warn("Neo Captura: orden fallida", e); }
      await pausa(500);
    }
    ocupado = "";
    if (esta !== conexion || !conectado) return pintar();
    const st = captura.estadoBoli;
    log("estado del bolígrafo", st);
    if (st && !st.guardadoSinConexion) aviso("El bolígrafo no ha activado el guardado sin conexión: pon y quita la tapa y vuelve a conectarlo.", true);
    await descargarMemoria(esta);
  }

  async function descargarMemoria(esta) {
    const sigue = () => esta === conexion && conectado;
    ocupado = "Leyendo la memoria del bolígrafo…"; pintar();
    Object.assign(captura, { bloques: [], anunciados: 0 });
    const notas = await esperar((t) => t === 48, () => pluma.RequestOfflineNoteList(0, 0), 8000);
    log("libretas en la memoria", notas);
    for (const n of Array.isArray(notas) ? notas : []) {
      if (!sigue()) break;
      await esperar((t, a) => (t === 51 && a >= 100) || t === 53, () => pluma.RequestOfflineData(n.Section, n.Owner, n.Note, false, []), 120000);
    }
    if (notas?.length && sigue()) await pausa(1500); // el último bloque puede llegar después del 100 %
    ocupado = "";
    if (!sigue()) return pintar();
    if (!Array.isArray(notas)) { pintar(); return aviso("El bolígrafo no respondió al pedirle su memoria. Pon y quita la tapa y vuelve a conectarlo.", true); }
    if (!notas.length) return pintar();
    const leidos = await leerMemoria(captura.bloques);
    const completa = leidos.length >= captura.anunciados;
    const ya = new Set(captura.trazos.map(clave));
    const nuevos = leidos.filter((tr) => tr.puntos.length && !ya.has(clave(tr)) && !guardados.has(clave(tr)));
    log("memoria:", leidos.length, "trazos,", captura.anunciados, "anunciados,", nuevos.length, "nuevos");
    memoria = completa ? { notas, conexion: esta } : null;
    if (completa && leidos.every((tr) => !tr.puntos.length || guardados.has(clave(tr)))) { // todo lo que tenía ya estaba guardado
      if (await borrarMemoria()) aviso("La memoria del bolígrafo ya estaba guardada: se ha borrado del bolígrafo.");
      return;
    }
    captura.trazos = [...captura.trazos, ...nuevos].sort((a, b) => a.tBajada - b.tBajada);
    if (nuevos.length) verPagina(nuevos[0].pagina);
    const n = new Set(nuevos.map((tr) => tr.pagina)).size;
    if (completa) aviso(`Descargado de la memoria del bolígrafo: ${nuevos.length} trazos${n > 1 ? ` en ${n} páginas` : ""}. Al guardar el _puntos.csv, se borrará del bolígrafo.`);
    else aviso(`Descarga incompleta de la memoria (${leidos.length} de ${captura.anunciados} trazos). Guarda lo descargado y vuelve a conectar el bolígrafo; su memoria no se borrará.`, true);
    pintar();
  }

  // Borra del bolígrafo las libretas descargadas, por sección y propietario.
  async function borrarMemoria() {
    const { notas } = memoria;
    memoria = null;
    ocupado = "Borrando la memoria del bolígrafo…"; pintar();
    let ok = true;
    for (const ns of Map.groupBy(notas, (n) => `${n.Section}.${n.Owner}`).values()) {
      const r = await esperar((t) => t === 165, () => pluma.RequestOfflineDelete(ns[0].Section, ns[0].Owner, ns.map((n) => n.Note)), 8000);
      if (!r || r.Result === false) ok = false;
    }
    ocupado = "";
    pintar();
    if (!ok) aviso("El bolígrafo no confirmó el borrado de su memoria; se volverá a intentar al conectarlo. Lo ya guardado no se repetirá.", true);
    return ok;
  }

  // Guardar: descarga un fichero en el formato elegido y deja la pantalla como está, para poder bajar otros formatos
  // de la misma grabación. Lo del bolígrafo queda guardado al bajar el _puntos.csv (y entonces se borra su memoria); lo de
  // la balanza, al bajar el _balanza.csv.
  $("guardar").onclick = async () => {
    const ts = captura.trazos.filter((tr) => tr.puntos.length || tr.errores.length).sort((a, b) => a.tBajada - b.tBajada); // en orden de hora
    const d = captura.desfase, f = $("formato").value;
    if (f !== "_balanza.csv" && !Number.isFinite(d)) return aviso("Falta la hora del bolígrafo: vuelve a conectarlo y guarda otra vez.", true);
    nombre ??= `neo_${nuevoSello()}`;
    descargar(nombre + f, { "_puntos.csv": () => generarCsv(ts, d), "_puntos.svc": () => generarSvc(ts, d),
      "_metadatos.json": () => generarJson(ts, d, `${nombre}_puntos.svc`),
      "_balanza.csv": () => generarCsvBalanza(lecturas) }[f]());
    const hecho = `Descargado ${nombre}${f} en la carpeta de descargas de Chrome.`;
    aviso(hecho);
    if (f === "_balanza.csv") balanzaHasta = lecturas.length;
    if (f !== "_puntos.csv") return;
    csvHasta = nBoli();
    for (const tr of ts) guardados.add(clave(tr));
    localStorage.setItem("neoCapturaGuardados", JSON.stringify([...guardados].slice(-20000)));
    const borrar = memoria && memoria.conexion === conexion && conectado; // si se desconectó, puede haber algo nuevo en la memoria
    if (!borrar) memoria = null;
    if (borrar && (await borrarMemoria())) aviso(`${hecho} Memoria del bolígrafo borrada.`);
  };
  $("descartar").onclick = () => {
    if (sinGuardar() && !confirm("¿Empezar una grabación nueva? Falta guardar el _puntos.csv o el _balanza.csv y se perderá.")) return;
    memoria = null; // lo que venía de la memoria y no se guardó sigue en el bolígrafo y se volverá a descargar al conectar
    vaciar();
    aviso();
  };
  $("anterior").onclick = () => pasarPagina(-1);
  $("siguiente").onclick = () => pasarPagina(1);

  // Balanza: lee lo que mande (transmisión continua o al pulsar PRINT), sin enviarle órdenes. Cada línea se guarda con
  // la hora del ordenador al llegar (Date.now(), el mismo reloj que t_ordenador_ms del _puntos.csv).
  const cerrarBalanza = () => { puerto = null; lectorSerie?.cancel().catch(() => {}); };
  $("balanza").onclick = async () => {
    if (puerto) return cerrarBalanza();
    let p;
    try {
      p = await navigator.serial.requestPort();
      await p.open({ baudRate: Number($("baudios").value) });
    } catch (e) { if (e?.name !== "NotFoundError") aviso(`No se pudo abrir la balanza: ${e?.message || e}`, true); return; }
    puerto = p; pintar();
    let resto = "";
    while (puerto === p && p.readable) { // un error de la línea serie (paridad, desbordamiento…) no corta la lectura
      lectorSerie = p.readable.getReader();
      try {
        for (let r; !(r = await lectorSerie.read()).done;) {
          const t = Date.now(), b = leerBalanza(resto, r.value);
          resto = b.resto.slice(-200); // sin saltos de línea (baudios equivocados) no crece sin límite
          for (const l of b.lecturas) lecturas.push({ t, ...l });
        }
      } catch (e) { log("balanza", e); } finally { lectorSerie.releaseLock(); }
    }
    await p.close().catch(() => {});
    if (puerto === p) { puerto = null; aviso("Se ha desconectado la balanza.", true); } // cable quitado
    pintar();
  };
  addEventListener("pagehide", cerrarBalanza);
  addEventListener("beforeunload", (e) => { if (sinGuardar()) e.preventDefault(); });
  pintar();
}

// Descarga en la carpeta de descargas de Chrome, sin pedir permisos (un fichero por clic).
function descargar(nombre, texto) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([texto], { type: "application/octet-stream" })); // en Android, sin «.txt» añadido
  a.download = nombre;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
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
