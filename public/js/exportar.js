// Ficheros de cada tarea: .svc (formato de HandAQUS y SVC ANALYTICS), CSV con todo en bruto y JSON de metadatos.
import { MM_POR_NCODE, horasTrazos } from "./modelo.js";

export const VERSION_APP = "1.0.0";
// SVC ANALYTICS (Persistence/SettingsFile.properties): tabletPxDimensions=65024x40640 y
// tabletMmDimensions=325.1x203.2 → 200 unidades por mm en los dos ejes.
export const UNIDADES_POR_MM = 200;
export const ALTO_HOJA_MM = 297; // A4 en vertical: y = distancia al borde inferior de la hoja

export function medianocheLocal(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const dos = (n) => String(n).padStart(2, "0");
export function sello(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}${dos(d.getMonth() + 1)}${dos(d.getDate())}-${dos(d.getHours())}${dos(d.getMinutes())}`;
}
export function isoLocal(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const s = off >= 0 ? "+" : "-";
  const ms3 = String(d.getMilliseconds()).padStart(3, "0");
  return `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}T${dos(d.getHours())}:${dos(d.getMinutes())}:${dos(d.getSeconds())}.${ms3}${s}${dos(Math.floor(Math.abs(off) / 60))}:${dos(Math.abs(off) % 60)}`;
}

export function slug(texto) {
  const s = String(texto ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "tarea";
}

export const RE_PARTICIPANTE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;
export function nombreBase(participante, tareaId, ms) {
  return `${participante}_${slug(tareaId)}_${sello(ms)}`;
}

// ───────────── .svc ─────────────
// Filas: una por punto sobre el papel (estado 1, presión en bruto) y, entre dos trazos, una fila de
// estado 0 al levantar (hora de la subida, última posición) y otra antes de apoyar (hora de la bajada,
// primera posición del trazo siguiente). Entre ambas, los puntos en el aire reales si llegan (estado 0,
// presión 0). Sin aire antes del primer trazo ni después del último, como deja HandAQUS sus ficheros.
export function construirSvc(tarea, { desfase = 0, unidadesPorMm = UNIDADES_POR_MM, altoHojaMm = ALTO_HOJA_MM } = {}) {
  const k = unidadesPorMm;
  const X = (x) => Math.round(x * MM_POR_NCODE * k);
  const Y = (y) => Math.round((altoHojaMm - y * MM_POR_NCODE) * k);
  const trazos = horasTrazos(tarea.trazos);
  // Puntos en el aire: su hora del bolígrafo no es fiable tras una pausa (el incremento se satura en
  // 255 ms y la racha queda anclada a la última subida), así que se fecha por su llegada menos el retraso
  // mediano de los puntos de la tarea, pasado al reloj del bolígrafo.
  const retrasos = tarea.filas.filter((f) => f.tipo === "punto" && Number.isFinite(f.t) && Number.isFinite(f.tPen))
    .map((f) => f.t - f.tPen).sort((a, b) => a - b);
  const retraso = retrasos.length ? retrasos[retrasos.length >> 1] : null;
  const aire = tarea.filas.filter((f) => f.tipo === "aire" && Number.isFinite(f.x) && Number.isFinite(f.y))
    .map((f) => ({ f, tPen: retraso != null && Number.isFinite(f.t) ? f.t - retraso : f.tPen }))
    .filter((h) => Number.isFinite(h.tPen))
    .sort((a, b) => a.tPen - b.tPen);
  const filas = [];
  let aireUsado = 0, prevUp = null;
  trazos.forEach(({ pts, ini: t0, fin: t1 }, i) => {
    if (i > 0) {
      for (const h of aire) if (h.tPen > prevUp && h.tPen < t0) { filas.push({ x: h.f.x, y: h.f.y, tPen: h.tPen, e: 0, p: 0, ref: h.f }); aireUsado++; }
      filas.push({ x: pts[0].x, y: pts[0].y, tPen: t0, e: 0, p: 0, ref: null, sint: "antes_de_apoyar" });
    }
    for (const p of pts) filas.push({ x: p.x, y: p.y, tPen: p.tPen, e: 1, p: Number.isFinite(p.f) ? p.f : 0, ref: p });
    if (i < trazos.length - 1) filas.push({ x: pts.at(-1).x, y: pts.at(-1).y, tPen: t1, e: 0, p: 0, ref: null, sint: "al_levantar" });
    prevUp = t1;
  });
  const d = Number.isFinite(desfase) ? desfase : 0;
  const medianoche = filas.length ? medianocheLocal(filas[0].tPen - d) : null;
  const anot = new Map();
  let decrecientes = 0, repetidas = 0, negativas = 0, xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  const lineas = filas.map((f, i) => {
    const v = [X(f.x), Y(f.y), Math.round(f.tPen - d - medianoche), f.e, 0, 0, Math.round(f.p)].map((n) => (Object.is(n, -0) ? 0 : n));
    f.v = v;
    if (f.ref) anot.set(f.ref, { fila: i + 1, t: v[2] });
    if (i > 0) {
      const tPrev = filas[i - 1].v[2];
      if (v[2] < tPrev) decrecientes++;
      else if (v[2] === tPrev && filas[i - 1].e === f.e) repetidas++;
    }
    if (v[0] < 0 || v[1] < 0) negativas++;
    xMin = Math.min(xMin, v[0]); xMax = Math.max(xMax, v[0]); yMin = Math.min(yMin, v[1]); yMax = Math.max(yMax, v[1]);
    return v.join(" ");
  });
  const texto = filas.length ? `${filas.length}\n${lineas.join("\n")}\n` : "";
  return {
    texto, anot, medianoche,
    resumen: {
      filas: filas.length,
      filas_papel: filas.filter((f) => f.e === 1).length,
      filas_aire_al_levantar: filas.filter((f) => f.sint === "al_levantar").length,
      filas_aire_antes_de_apoyar: filas.filter((f) => f.sint === "antes_de_apoyar").length,
      filas_aire_reales: aireUsado,
      trazos: trazos.length,
      subidas_corregidas: trazos.filter((x) => x.subidaCorregida).length,
      t_primera: filas.length ? filas[0].v[2] : null,
      t_ultima: filas.length ? filas.at(-1).v[2] : null,
      x_rango: filas.length ? [xMin, xMax] : null,
      y_rango: filas.length ? [yMin, yMax] : null,
      coordenadas_negativas: negativas,
      t_decrecientes: decrecientes,
      t_repetidas_mismo_estado: repetidas,
    },
  };
}

// ───────────── CSV ─────────────
export const COLUMNAS_CSV = ["n", "tipo", "trazo", "seccion", "propietario", "libreta", "pagina", "x_ncode", "y_ncode",
  "presion", "inclinacion_x", "inclinacion_y", "giro", "dt_ms", "t_boligrafo_ms", "t_ordenador_ms", "t_llegada_ms",
  "conexion", "contador", "salto_contador", "img_total", "img_procesadas", "img_ok", "img_enviadas",
  "puntos_declarados", "puntos_recibidos", "error_codigo", "error_clase", "error_brillo", "error_exposicion",
  "fila_svc", "t_svc"];

const num = (v) => (v == null || !Number.isFinite(v) ? "" : Number.isInteger(v) ? String(v) : String(+v.toFixed(3)));
const num1 = (v) => (v == null || !Number.isFinite(v) ? "" : Number.isInteger(v) ? String(v) : String(+v.toFixed(1)));

export function construirCsv(tarea, { desfase = 0, anot = new Map() } = {}) {
  const d = Number.isFinite(desfase) ? desfase : 0;
  const out = [COLUMNAS_CSV.join(",")];
  tarea.filas.forEach((f, i) => {
    const a = anot.get(f), c = f.cam, e = f.err;
    const v = [i + 1, f.tipo, f.s?.n ?? "", f.sec ?? "", f.own ?? "", f.note ?? "", f.page ?? "",
      f.x == null ? "" : f.x.toFixed(2), f.y == null ? "" : f.y.toFixed(2),
      num(f.f), num(f.tx), num(f.ty), num(f.tw), num(f.dt), num(f.tPen),
      f.tPen == null ? "" : num1(f.tPen - d), num1(f.t), f.con ?? "", num(f.ec), f.salto ? 1 : "",
      c ? c.imgTotal : "", c ? c.imgProc : "", c ? c.imgOk : "", c ? c.imgSent : "", c ? c.dotCount : "", c ? c.dotsReceived : "",
      e ? e.codigo : "", e ? e.clase : "", e ? e.brillo : "", e ? e.exposicion : "",
      a ? a.fila : "", a ? a.t : ""];
    out.push(v.join(","));
  });
  return out.join("\n") + "\n";
}

// ───────────── Todo junto ─────────────
// Devuelve los ficheros de una tarea ya cerrada. `base` es el nombre sin extensión (P01_frase_20261203-1012).
export function exportarTarea(tarea, { base, unidadesPorMm = UNIDADES_POR_MM, altoHojaMm = ALTO_HOJA_MM, extra = {} } = {}) {
  const des = tarea.desfase;
  const desfase = des && Number.isFinite(des.ms) ? des.ms : 0;
  const svc = construirSvc(tarea, { desfase, unidadesPorMm, altoHojaMm });
  const csv = construirCsv(tarea, { desfase, anot: svc.anot });
  const res = tarea.resumen();
  const nombres = { svc: `${base}.svc`, csv: `${base}.csv`, json: `${base}.json`, paquetes: `crudo/${base}_paquetes.ndjson` };
  const v = tarea.boli?.version, e = tarea.boli?.estado;
  const avisos = [...tarea.avisos];
  if (!des) avisos.push("No se pudo medir el desfase del reloj: t del .svc usa la hora del bolígrafo sin corregir.");
  if (svc.resumen.coordenadas_negativas) avisos.push(`${svc.resumen.coordenadas_negativas} filas del .svc tienen x o y negativas: la hoja es más alta que el alto configurado (${altoHojaMm} mm).`);
  if (svc.resumen.t_decrecientes) avisos.push(`${svc.resumen.t_decrecientes} filas del .svc tienen una t menor que la anterior.`);
  if (svc.resumen.t_repetidas_mismo_estado) avisos.push(`${svc.resumen.t_repetidas_mismo_estado} filas del .svc repiten la t de la anterior con el mismo estado.`);
  if (res.puntos_sin_bajada) avisos.push(`${res.puntos_sin_bajada} puntos sin bajada (por ejemplo, la tarea empezó con el bolígrafo apoyado): están en el CSV y no en el .svc.`);
  if (res.saltos_contador) avisos.push(`${res.saltos_contador} saltos en el contador de eventos del bolígrafo: puede faltar algún paquete.`);
  if (svc.resumen.subidas_corregidas) avisos.push(`${svc.resumen.subidas_corregidas} subidas fechadas por el bolígrafo después de la bajada siguiente (trazos muy seguidos): la fila de aire al levantar va en el punto medio entre el último punto y esa bajada.`);
  const sinSubida = tarea.trazos.filter((s) => s.sinSubida || !Number.isFinite(s.tUp)).length;
  if (sinSubida) avisos.push(`${sinSubida} trazos sin subida (desconexión o tarea terminada con el bolígrafo apoyado): se toma el último punto como subida.`);
  const ajustes = (tarea.conexionesInfo || []).map((c) => c.ajustes_aplicados).filter(Boolean);
  const meta = {
    aplicacion: { nombre: "Neo Captura", version: VERSION_APP, ...extra.aplicacion },
    participante: tarea.participante,
    tarea: { id: slug(tarea.def.id), nombre: tarea.def.nombre, pagina_ncode_asociada: tarea.def.pagina, origen: tarea.origen },
    inicio: isoLocal(tarea.inicio),
    fin: isoLocal(tarea.fin),
    zona_horaria: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ficheros: nombres,
    boligrafo: {
      modelo: v?.deviceName ?? null, nombre: v?.subName ?? null, firmware: v?.firmware ?? null, protocolo: v?.protocol ?? null,
      mac: v?.mac ?? null, bateria_pct: e?.battery ?? null, presion_maxima: tarea.boli?.maxPresion ?? null,
      ajustes_al_terminar: e ? { down_sampling: !!e.downSampling, guardado_sin_conexion: !!e.offlineSave, hover: !!e.hover } : null,
      conexiones: tarea.conexionesInfo || [],
    },
    reloj: {
      desfase_ms: des ? +des.ms.toFixed(1) : null,
      definicion: "hora del bolígrafo − hora del ordenador. Se resta a la hora de cada punto para tener la hora del ordenador.",
      metodo: "máximo de (hora del bolígrafo − hora de llegada al ordenador) en las respuestas de estado, bajadas y subidas: la muestra que llegó antes. La hora del bolígrafo no se modifica. Error absoluto esperado de unas decenas de ms; no afecta a los intervalos.",
      muestras: des?.muestras ?? 0, fuentes: des?.fuentes ?? {}, rango_muestras_ms: des?.rango_ms ?? null,
      medianoche_local_ms_unix: svc.medianoche,
    },
    svc: {
      columnas: ["x", "y", "t", "estado", "azimut", "altitud", "presion"],
      formato: "primera línea: número de filas; después una fila por muestra con 7 enteros separados por un espacio (como HandAQUS y SVC ANALYTICS)",
      unidades_por_mm: unidadesPorMm,
      mm_por_unidad_ncode: MM_POR_NCODE,
      escala: "nominal: 1 unidad Ncode = 8 × 7 / 600 pulgadas = 2,3707 mm (constante NCODE_SIZE_IN_INCH del SDK de NeoLAB); sin calibrar con regla",
      x: `round(x_ncode × ${MM_POR_NCODE.toFixed(6)} × ${unidadesPorMm})`,
      y: `round((${altoHojaMm} − y_ncode × ${MM_POR_NCODE.toFixed(6)}) × ${unidadesPorMm}): crece hacia arriba, como en HandAQUS; 0 = borde inferior de una hoja de ${altoHojaMm} mm`,
      alto_hoja_mm: altoHojaMm,
      t: "ms desde las 00:00 locales del día del primer punto, con la hora del ordenador (hora del bolígrafo − desfase); sigue creciendo si se pasa la medianoche",
      estado: "1 sobre el papel; 0 en el aire",
      filas_de_aire: "entre dos trazos, una fila de estado 0 al levantar (hora de la subida, última posición) y otra antes de apoyar (hora de la bajada, primera posición del trazo siguiente); entre ellas, los puntos en el aire reales si llegan (modo hover), fechados por su llegada menos el retraso mediano de los puntos, porque su hora del bolígrafo no es fiable tras una pausa. Sin aire antes del primer trazo ni después del último, como HandAQUS.",
      azimut_altitud: "0: el bolígrafo no da ángulos en grados; la inclinación y el giro en bruto están en el CSV",
      presion: `valor bruto del bolígrafo, sin reescalar (0–${tarea.boli?.maxPresion ?? 852}); 0 en las filas de aire`,
      tiempos_en_svc_analytics: "el tiempo en el aire sale exacto (de la subida a la bajada siguiente). El tiempo sobre el papel va del primer al último punto de cada trazo: no incluye los ~20 ms entre la bajada y el primer punto ni entre el último punto y la subida (el tiempo de contacto real está en resumen.tiempo_apoyado_ms y en el CSV)",
      svc_analytics: `para el porcentaje de presión, poner tabletMaxPressure=${tarea.boli?.maxPresion ?? 852} en su configuración (por defecto 1024)`,
      ...svc.resumen,
    },
    csv: {
      separador: ",", decimales: ".",
      tipos: { bajada: "el bolígrafo toca el papel (hora del bolígrafo)", pagina: "página Ncode (sección.propietario.libreta.página)",
        punto: "punto sobre el papel", subida: "el bolígrafo se levanta, con los contadores de la cámara",
        aire: "punto en el aire (solo con hover activado)", error_camara: "imagen de la cámara sin leer",
        punto_sin_bajada: "punto sin bajada previa" },
      unidades: { x_ncode: "unidades Ncode (2 decimales)", presion: "bruta", inclinacion: "bytes en bruto, sin unidades angulares",
        t_boligrafo_ms: "ms Unix en el reloj del bolígrafo", t_ordenador_ms: "t_boligrafo_ms − desfase",
        t_llegada_ms: "llegada de la notificación Bluetooth al ordenador (ms Unix)", fila_svc: "número de fila en el .svc (sin contar la primera línea)" },
    },
    ajustes_del_boligrafo: ajustes.length ? ajustes : null,
    resumen: { ...res, duracion_tarea_ms: tarea.fin != null && tarea.inicio != null ? tarea.fin - tarea.inicio : null },
    memoria: tarea.memoria ?? undefined,
    avisos,
    ...extra.meta,
  };
  const paquetes = tarea.paquetes.map((p) => JSON.stringify(p)).join("\n") + (tarea.paquetes.length ? "\n" : "");
  return {
    base, nombres, svc, resumen: res,
    ficheros: [
      { nombre: nombres.svc, contenido: svc.texto, tipo: "text/plain" },
      { nombre: nombres.csv, contenido: csv, tipo: "text/csv" },
      { nombre: nombres.json, contenido: JSON.stringify(meta, null, 2) + "\n", tipo: "application/json" },
      { nombre: nombres.paquetes, contenido: paquetes, tipo: "application/x-ndjson" },
    ],
    meta,
  };
}
