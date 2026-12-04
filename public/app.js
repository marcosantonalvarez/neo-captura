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
      const tr = { pagina: `${b.libreta}.${u32(d, i)}`, tBajada: u64(d, i + 4), tSubida: u64(d, i + 12), puntos: [] };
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
  const c = { trazos: [], grabando: false, desfase: -Infinity, actual: null, tBoli: null, pagina: null, bloques: [] };
  c.evento = (ev) => {
    if (ev.llegada !== undefined) c.desfase = Math.max(c.desfase, ev.tBoli - ev.llegada);
    if (ev.tipo === "memoria") c.bloques.push(ev);
    if (ev.tipo === "memoriaAnunciada") c.anunciados = (c.anunciados ?? 0) + ev.trazos;
    if (ev.tipo === "estado") c.estadoBoli = ev;
    if (ev.tipo === "pagina") { c.pagina = ev.pagina; if (c.actual) c.actual.pagina = ev.pagina; }
    if (ev.tipo === "bajada") {
      c.tBoli = ev.tBoli;
      c.actual = { tBajada: ev.tBoli, tSubida: null, pagina: c.pagina, puntos: [] };
      if (c.grabando) c.trazos.push(c.actual);
    } else if (ev.tipo === "punto" || ev.tipo === "error") {
      if (c.tBoli !== null) c.tBoli += ev.dt;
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

// CSV con los datos en bruto del bolígrafo: un punto por fila, sin convertir.
export function generarCsv(trazos, desfase) {
  const filas = ["trazo,pagina,x_ncode,y_ncode,presion,t_boli_ms,t_ordenador_ms,inclinacion_x,inclinacion_y,giro"];
  trazos.forEach((tr, i) => {
    for (const q of tr.puntos) filas.push([i + 1, tr.pagina ?? "", q.x, q.y, q.p, q.t, Math.round(q.t - desfase), q.tx, q.ty, q.giro].join(","));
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
// ---------- Interfaz ----------
if (typeof document !== "undefined") iniciar();

function iniciar() {
  const $ = (id) => document.getElementById(id);
  const ctx = $("lienzo").getContext("2d");
  const escala = $("lienzo").width / ANCHO_HOJA_MM; // px por mm de la página
  const aviso = (texto = "") => { $("aviso").textContent = texto; $("motivo").hidden = !!texto; }; // un solo mensaje a la vez
  let sdk = null, pluma = null, conectado = false, probada = false, previo = null, puntos = 0, sello = "", pendiente = false;
  let vista = null, notasMemoria = null, memoriaVacia = null, ocupado = false; // página del visor; libretas descargadas; estado de la memoria
  const nuevoSello = (d = new Date(), z = (n) => String(n).padStart(2, "0")) => // hora local en el nombre del fichero
    `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;

  const dibujar = (q, primero) => {
    const p = { x: q.x * MM_POR_NCODE * escala, y: q.y * MM_POR_NCODE * escala };
    if (!primero && previo) {
      ctx.lineWidth = (0.25 + q.p / 1000) * escala;
      ctx.beginPath(); ctx.moveTo(previo.x, previo.y); ctx.lineTo(p.x, p.y); ctx.stroke();
    }
    previo = p;
  };
  // Conectado, el bolígrafo no guarda nada en su memoria: lo escrito en pausa no se puede perder. Si la grabación
  // actual no está guardada, se aparta y pasa a la siguiente; si no, empieza una grabación nueva.
  let enPausa = [];
  const captura = crearCaptura((q, primero, tr) => {
    if (!captura.grabando && conectado && primero) {
      if (pendiente) { enPausa.push(tr); aviso("En pausa: lo que escribes se guarda aparte y pasará a la grabación siguiente."); }
      else { empezar(); captura.trazos.push(tr); }
    }
    if (!captura.grabando) return;
    puntos++;
    pendiente = true;
    if (tr.pagina !== vista) verPagina(tr.pagina); // al cambiar de página, el visor la sigue
    else dibujar(q, primero);
    pintar();
  });
  const paginas = () => [...new Set(captura.trazos.filter((tr) => tr.puntos.length).map((tr) => tr.pagina))];
  function verPagina(p) {
    vista = p;
    ctx.clearRect(0, 0, $("lienzo").width, $("lienzo").height);
    for (const tr of captura.trazos) if (tr.pagina === p) tr.puntos.forEach((q, i) => dibujar(q, i === 0));
    pintar();
  }
  const pasarPagina = (paso) => { const ps = paginas(); verPagina(ps[(ps.indexOf(vista) + paso + ps.length) % ps.length]); };
  let espera = null; // mensaje del SDK que se está esperando
  const esperar = (pred, accion, ms) => new Promise((ok) => {
    const t = setTimeout(() => { espera = null; ok(null); }, ms);
    espera = { pred, ok: (args) => { clearTimeout(t); espera = null; ok(args ?? true); } };
    accion();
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
    const motivo = !conectado || ocupado ? "" : memoriaVacia ? "La memoria del bolígrafo está vacía."
      : captura.grabando ? "Pulsa «Parar» para descargar la memoria del bolígrafo." : "";
    $("memoria").disabled = !conectado || ocupado || !!motivo;
    $("borrar").disabled = !conectado || ocupado || !!motivo;
    $("motivo").textContent = motivo;
    const ps = paginas();
    $("paginas").hidden = ps.length < 2;
    $("pagina").textContent = `Página ${String(vista ?? "?").split(".").pop()} · ${ps.indexOf(vista) + 1} de ${ps.length}`;
  }

  function vaciar() { // quita la grabación de la pantalla
    pendiente = false;
    captura.trazos = [];
    puntos = 0;
    vista = null;
    ctx.clearRect(0, 0, $("lienzo").width, $("lienzo").height);
  }
  function empezar() {
    if (pendiente && !confirm("La grabación actual no se ha guardado en .svc. ¿Borrarla y empezar una nueva?")) return;
    vaciar();
    [captura.trazos, enPausa] = [enPausa, []];
    puntos = captura.trazos.reduce((n, tr) => n + tr.puntos.length, 0);
    pendiente = puntos > 0;
    captura.grabando = true;
    sello = nuevoSello();
    if (puntos) verPagina(captura.trazos.at(-1).pagina);
    aviso();
    pintar();
  }

  const linux = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent) && /Chrome\//.test(navigator.userAgent);
  if (!navigator.bluetooth) aviso(linux ? "En Linux, Chrome trae el Bluetooth desactivado: abre chrome://flags/#enable-web-bluetooth, ponlo en «Enabled» y reinicia Chrome."
    : "Este navegador no puede conectar con el bolígrafo. Abre la aplicación en Google Chrome, en un ordenador.");

  let intento = 0; // cada pulsación de «Conectar» deja sin efecto la anterior
  $("conectar").onclick = async () => {
    if (!navigator.bluetooth) return;
    try {
      const disponible = await navigator.bluetooth.getAvailability?.().catch(() => true);
      if (disponible === false) return aviso("Este ordenador no tiene Bluetooth o Chrome no lo detecta.");
      sdk ??= await import("./vendor/web_pen_sdk/web_pen_sdk.js");
      sdk.PenHelper.debugMode?.(false);
      const dispositivo = await navigator.bluetooth.requestDevice({ filters: FILTROS });
      const este = ++intento;
      // Un intento anterior puede seguir colgado (connect() sin respuesta, y el SDK espera sin límite):
      // disconnect() lo cancela. Se hace siempre, como al recargar la página.
      dispositivo.gatt?.disconnect();
      await new Promise((r) => setTimeout(r, 500));
      aviso("Conectando…");
      probada = false;
      sdk.PenHelper.dotCallback = () => {};
      sdk.PenHelper.messageCallback = (_mac, tipo, args) => mensaje(tipo, dispositivo, args);
      sdk.PenHelper.pens = sdk.PenHelper.pens.filter((p) => p.device !== dispositivo && p.device?.gatt?.connected);
      sdk.PenHelper.connectingQueue = [];
      sdk.PenHelper.connectDevice(dispositivo);
      setTimeout(() => { // sin respuesta en 15 s: se corta para poder volver a intentarlo sin recargar
        if (este !== intento || conectado) return;
        dispositivo.gatt?.disconnect();
        aviso("No se ha podido conectar. Pon y quita la tapa del bolígrafo y vuelve a pulsar «Conectar bolígrafo».");
      }, 15000);
    } catch (e) {
      if (/adapter/i.test(e?.message)) aviso("Google Chrome no puede usar el Bluetooth: actívalo en el ordenador (en Mac, permite a Google Chrome usarlo en Ajustes del Sistema › Privacidad y seguridad › Bluetooth).");
      else if (e?.name === "NotAllowedError" || e?.name === "SecurityError") aviso("Google Chrome no puede usar el Bluetooth: comprueba que está activado (en Mac, permitido para Google Chrome en Ajustes del Sistema › Privacidad y seguridad › Bluetooth).");
      else if (e?.name !== "NotFoundError") aviso(`No se pudo conectar: ${e?.message || e}`);
    }
  };

  function mensaje(tipo, dispositivo, args) {
    if (espera?.pred(tipo, args)) espera.ok(args);
    const boli = sdk.PenHelper.pens.find((p) => p.device === dispositivo) || sdk.PenHelper.pens.at(-1);
    if (tipo === 1) { // autorizado: se graba desde ya; guardado sin conexión activado para escribir sin ordenador
      conectado = true;
      pluma = boli;
      preparar(boli);
      aviso();
      if (!captura.grabando && !pendiente) empezar();
      else if (!captura.grabando) aviso("Hay una grabación sin guardar: guárdala o pulsa «Empezar» para una nueva.");
    } else if (tipo === 2) { // pide contraseña: se prueba 0000 una sola vez
      if (!probada) { probada = true; boli?.InputPassword?.("0000"); }
      else aviso("El bolígrafo tiene contraseña. Quítala con la aplicación Neo Studio y vuelve a conectar.");
    } else if (tipo === 4) { // desconectado (al cortar un intento colgado también llega: entonces no se avisa)
      if (!conectado) return pintar();
      conectado = false;
      aviso("Se ha perdido la conexión. Lo que se escriba mientras tanto queda en la memoria del bolígrafo. Pulsa «Conectar bolígrafo» y vuelve a elegirlo en la lista.");
    }
    pintar();
  }

  // Ajustes de uno en uno (el bolígrafo atiende una orden cada vez) y comprobación en su estado.
  async function preparar(boli) {
    const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
    for (const orden of [() => boli.mClientV2.ReqSetupDownSampling(false), () => boli.SetOfflineDataEnable(true), () => boli.RequestPenStatus()]) {
      try { orden(); } catch (e) { console.warn("Neo Captura: orden fallida", e); }
      await pausa(500);
    }
    const st = captura.estadoBoli;
    console.info("Neo Captura: estado del bolígrafo", st);
    if (st && !st.guardadoSinConexion) aviso("El bolígrafo no ha activado el guardado sin conexión: desconéctalo y vuelve a conectarlo.");
    const n = await esperar((t) => t === 48, () => boli.RequestOfflineNoteList(0, 0), 8000);
    console.info("Neo Captura: libretas en la memoria", n);
    memoriaVacia = Array.isArray(n) ? n.length === 0 : null;
    if (memoriaVacia === false) aviso("Hay escritura sin conexión en la memoria del bolígrafo: para recuperarla, pulsa «Parar» y «Descargar memoria».");
    pintar();
  }

  $("alternar").onclick = () => {
    if (captura.grabando) { captura.grabando = false; pintar(); }
    else empezar();
  };
  // Lo escrito sin conexión se descarga sin borrarlo del bolígrafo y se guarda como una grabación más.
  $("memoria").onclick = async () => {
    if (pendiente && !confirm("La grabación actual no se ha guardado en .svc. ¿Borrarla y descargar la memoria?")) return;
    aviso("Leyendo la memoria del bolígrafo…");
    Object.assign(captura, { bloques: [], anunciados: 0 });
    ocupado = true;
    pintar();
    const notas = await esperar((t) => t === 48, () => pluma.RequestOfflineNoteList(0, 0), 8000);
    for (const n of Array.isArray(notas) ? notas : []) {
      await esperar((t, a) => (t === 51 && a >= 100) || t === 53, () => pluma.RequestOfflineData(n.Section, n.Owner, n.Note, false, []), 120000);
    }
    await new Promise((r) => setTimeout(r, 1500)); // el último bloque puede llegar después del 100 %
    ocupado = false;
    if (!Array.isArray(notas)) { pintar(); return aviso("El bolígrafo no respondió. Vuelve a pulsar «Descargar memoria»."); }
    const trazos = await leerMemoria(captura.bloques);
    if (!trazos.length) { memoriaVacia = true; pintar(); return aviso("La memoria del bolígrafo está vacía."); }
    const completa = trazos.length >= captura.anunciados;
    Object.assign(captura, { trazos, grabando: false });
    puntos = trazos.reduce((n, tr) => n + tr.puntos.length, 0);
    pendiente = true;
    sello = `${nuevoSello()}_memoria`;
    notasMemoria = completa ? notas : null; // si falta algo, no se ofrece borrar
    verPagina(paginas()[0]);
    const n = paginas().length;
    aviso(completa ? `Memoria descargada: ${trazos.length} trazos${n > 1 ? ` en ${n} páginas` : ""}. Guárdala y después podrás borrarla del bolígrafo.`
      : `Descarga incompleta: ${trazos.length} de ${captura.anunciados} trazos. Guárdala y vuelve a descargar antes de borrar la memoria.`);
  };
  $("anterior").onclick = () => pasarPagina(-1);
  $("siguiente").onclick = () => pasarPagina(1);
  $("svc").onclick = async () => {
    if (!(await descargar(`neo_${sello}.svc`, generarSvc(captura.trazos, captura.desfase)))) return;
    pendiente = false;
    // Tras guardar una descarga de la memoria, se ofrece borrarla del bolígrafo.
    if (notasMemoria?.length && sello.endsWith("_memoria") && conectado && confirm("Guardado. ¿Borrar la memoria del bolígrafo? También se quitará de la pantalla: si quieres el .csv o el .json, guárdalos antes.")) borrarMemoria(notasMemoria);
  };
  $("borrar").onclick = () => {
    const sinGuardar = sello.endsWith("_memoria") && pendiente;
    if (confirm(sinGuardar ? "Lo descargado de la memoria no está guardado y se perderá. ¿Borrar la memoria del bolígrafo igualmente?"
      : "¿Borrar la memoria del bolígrafo? Lo que no hayas descargado y guardado se perderá.")) borrarMemoria(null);
  };
  // Borra lo guardado sin conexión, por libreta (sección y propietario): las libretas descargadas o, si no se
  // indican, todas las que tenga el bolígrafo.
  async function borrarMemoria(notas) {
    notas ??= await esperar((t) => t === 48, () => pluma.RequestOfflineNoteList(0, 0), 8000);
    const grupos = Map.groupBy(Array.isArray(notas) ? notas : [], (n) => `${n.Section}.${n.Owner}`);
    let ok = Array.isArray(notas);
    for (const ns of grupos.values()) {
      const r = await esperar((t) => t === 165, () => pluma.RequestOfflineDelete(ns[0].Section, ns[0].Owner, ns.map((n) => n.Note)), 8000);
      if (!r || r.Result === false) ok = false;
    }
    notasMemoria = null;
    const quedan = await esperar((t) => t === 48, () => pluma.RequestOfflineNoteList(0, 0), 8000);
    memoriaVacia = Array.isArray(quedan) ? quedan.length === 0 : null;
    if (ok && sello.endsWith("_memoria")) vaciar(); // lo descargado de la memoria desaparece con ella
    aviso(ok ? "Memoria del bolígrafo borrada." : "El bolígrafo no confirmó el borrado: comprueba la memoria antes de seguir.");
    pintar();
  }
  $("csv").onclick = () => descargar(`neo_${sello}.csv`, generarCsv(captura.trazos, captura.desfase));
  $("json").onclick = () => descargar(`neo_${sello}.json`, generarJson(captura.trazos, captura.desfase, `neo_${sello}.svc`));

  addEventListener("beforeunload", (e) => { if (pendiente || enPausa.length) e.preventDefault(); });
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
