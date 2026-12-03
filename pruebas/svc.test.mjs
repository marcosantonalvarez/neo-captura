// Escritor .svc, CSV y JSON; lectura con las reglas del lector de SVC ANALYTICS.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { GRABACIONES, RAIZ, leerNdjson, reproducir, trama, T, le } from "./util.mjs";
import { leerSvc, tiempoSvcAnalytics, velocidadMediaSvcAnalytics, splitJava, parseInt32 } from "./lector_svc.mjs";
import { exportarTarea, construirSvc, COLUMNAS_CSV, medianocheLocal, nombreBase, slug } from "../public/js/exportar.js";
import { Captura, MM_POR_NCODE } from "../public/js/modelo.js";
import { crearZip } from "../public/js/zip.js";

const SALIDA = path.join(RAIZ, "pruebas", "salida");
fs.mkdirSync(SALIDA, { recursive: true });

// Comprobaciones de formato que no dependen del lector.
function comprobarFormato(texto) {
  assert.ok(texto.endsWith("\n"), "termina en salto de línea");
  assert.ok(!texto.includes("\r"), "sin \\r");
  assert.ok(/^[\x20-\x7e\n]*$/.test(texto), "solo ASCII imprimible");
  const lineas = texto.slice(0, -1).split("\n");
  assert.match(lineas[0], /^[1-9][0-9]*$/, "primera línea: entero");
  const n = Number(lineas[0]);
  assert.equal(lineas.length - 1, n, "la primera línea es el número de filas");
  const filas = lineas.slice(1).map((l, i) => {
    assert.match(l, /^-?[0-9]+( -?[0-9]+){6}$/, `fila ${i + 1}: 7 enteros con un solo espacio`);
    assert.ok(!/(^|\s)-?0[0-9]/.test(l), `fila ${i + 1}: sin ceros a la izquierda`);
    const v = l.split(" ").map(Number);
    assert.equal(v.length, 7);
    return v;
  });
  return filas;
}

function comprobarTarea(Tr, opciones = {}) {
  const ex = exportarTarea(Tr, { base: "P01_prueba_20261203-1200", ...opciones });
  const k = opciones.unidadesPorMm ?? 200, alto = opciones.altoHojaMm ?? 297;
  const texto = ex.svc.texto;
  const filas = comprobarFormato(texto);
  const d = Tr.desfase.ms;
  // Filas de papel = puntos, en orden y con la conversión de unidades
  const pts = Tr.trazos.flatMap((s) => s.puntos);
  const papel = filas.filter((v) => v[3] === 1);
  assert.equal(papel.length, pts.length, "una fila de estado 1 por punto");
  const m = medianocheLocal(pts[0].tPen - d);
  papel.forEach((v, i) => {
    const p = pts[i];
    assert.deepEqual(v, [Math.round(p.x * MM_POR_NCODE * k), Math.round((alto - p.y * MM_POR_NCODE) * k),
      Math.round(p.tPen - d - m), 1, 0, 0, p.f], `punto ${i + 1}`);
  });
  // Filas de aire: 0 de presión, ángulos a 0; 2 por hueco entre trazos más los puntos en el aire usados
  const aire = filas.filter((v) => v[3] === 0);
  assert.ok(aire.every((v) => v[6] === 0 && v[4] === 0 && v[5] === 0));
  const conPuntos = Tr.trazos.filter((s) => s.puntos.length).length;
  assert.equal(aire.length, 2 * (conPuntos - 1) + ex.svc.resumen.filas_aire_reales);
  assert.ok(filas.every((v) => v[3] === 0 || v[3] === 1));
  assert.notEqual(filas[0][3], 0, "no empieza en el aire");
  assert.notEqual(filas.at(-1)[3], 0, "no termina en el aire");
  // t creciente; nunca dos filas seguidas del mismo estado con la misma t (división por 0 en SVC ANALYTICS)
  for (let i = 1; i < filas.length; i++) {
    assert.ok(filas[i][2] >= filas[i - 1][2], `t creciente en la fila ${i + 1}`);
    if (filas[i][3] === filas[i - 1][3]) assert.ok(filas[i][2] > filas[i - 1][2], `t estrictamente creciente en la fila ${i + 1}`);
  }
  assert.ok(filas[0][2] > 0 && filas.at(-1)[2] < 2 * 86400000, "t en ms desde las 00:00");
  // El lector de SVC ANALYTICS lo acepta y da una sola señal con todas las filas
  const { n, lista } = leerSvc(texto);
  assert.equal(lista.length, 1, "una sola señal");
  assert.equal(lista[0].totalLines, n);
  // Tiempos que calcularía SVC ANALYTICS frente a los del modelo
  const sv = lista[0];
  const rt = (x) => Math.round(x - d - m);
  let papelEsp = 0;
  const usados = Tr.trazos.filter((s) => s.puntos.length);
  for (const s of usados) papelEsp += rt(s.puntos.at(-1).tPen) - rt(s.puntos[0].tPen);
  assert.equal(tiempoSvcAnalytics(sv, 1), papelEsp, "tiempo sobre el papel en SVC ANALYTICS = primer a último punto de cada trazo");
  // El tiempo en el aire de SVC ANALYTICS es exactamente el tiempo levantado entre trazos del modelo.
  assert.equal(tiempoSvcAnalytics(sv, 0), Tr.tiempos().levantado, "tiempo en el aire en SVC ANALYTICS = levantado");
  assert.ok(Number.isFinite(velocidadMediaSvcAnalytics(sv, 1)), "velocidad media en el papel finita");
  if (usados.length > 1) assert.ok(Number.isFinite(velocidadMediaSvcAnalytics(sv, 0)), "velocidad media en el aire finita");
  // CSV: mismas columnas en todas las filas y fila_svc apunta a la fila correcta
  const csv = ex.ficheros.find((f) => f.nombre.endsWith(".csv")).contenido.trim().split("\n");
  assert.equal(csv[0], COLUMNAS_CSV.join(","));
  assert.equal(csv.length - 1, Tr.filas.length);
  const iFila = COLUMNAS_CSV.indexOf("fila_svc"), iT = COLUMNAS_CSV.indexOf("t_svc"), iTipo = COLUMNAS_CSV.indexOf("tipo");
  for (const l of csv.slice(1)) {
    const c = l.split(",");
    assert.equal(c.length, COLUMNAS_CSV.length);
    if (c[iTipo] === "punto") assert.equal(filas[Number(c[iFila]) - 1][2], Number(c[iT]));
  }
  // JSON
  const meta = JSON.parse(ex.ficheros.find((f) => f.nombre.endsWith(".json")).contenido);
  assert.equal(meta.svc.unidades_por_mm, k);
  assert.equal(meta.svc.filas, n);
  assert.equal(meta.reloj.desfase_ms, +d.toFixed(1));
  return { ex, filas, meta };
}

for (const [nombre, carpeta] of Object.entries(GRABACIONES)) {
  const fichero = path.join(carpeta, "paquetes_crudos.ndjson");
  const hay = fs.existsSync(fichero);
  test(`${nombre}: .svc de toda la grabación`, { skip: !hay }, () => {
    const { tareas } = reproducir(leerNdjson(fichero));
    const { ex, meta } = comprobarTarea(tareas[0]);
    fs.writeFileSync(path.join(SALIDA, `${nombre}_todo.svc`), ex.svc.texto);
    // desfase como en analizar.py (máximo de estado, bajada y subida)
    assert.ok(meta.reloj.desfase_ms > 5000 && meta.reloj.desfase_ms < 8000);
    assert.deepEqual(meta.avisos.filter((a) => !/subidas fechadas/.test(a)), [], meta.avisos.join(" | "));
    if (nombre === "2026-12-02") assert.equal(meta.svc.subidas_corregidas, 2);
  });
  test(`${nombre}: .svc por tareas, con otras unidades y otro alto de hoja`, { skip: !hay }, () => {
    const { tareas } = reproducir(leerNdjson(fichero).map((p) => ({ ...p, tarea: p.tarea ?? "libre" })), { porTareas: true });
    for (const Tr of tareas) if (Tr.trazos.some((s) => s.puntos.length)) {
      comprobarTarea(Tr);
      comprobarTarea(Tr, { unidadesPorMm: 100, altoHojaMm: 210 });
    }
  });
}

test("2026-12-02: la tarea hover mete sus puntos en el aire reales entre trazos", { skip: !fs.existsSync(GRABACIONES["2026-12-02"]) }, () => {
  const { tareas } = reproducir(leerNdjson(path.join(GRABACIONES["2026-12-02"], "paquetes_crudos.ndjson")), { porTareas: true });
  const hov = tareas.find((t) => t.def.id === "hover");
  const r = hov.resumen();
  assert.ok(r.aire > 0, "hay puntos en el aire en el CSV");
  const ex = exportarTarea(hov, { base: "x" });
  assert.equal(ex.svc.resumen.filas_aire_reales, 0, "con un solo trazo no hay huecos entre trazos");
});

test("lector: rechaza separadores dobles, decimales y primera línea mala", () => {
  assert.throws(() => leerSvc("1\n1  2 3 1 0 0 5\n").lista[0]);
  assert.throws(() => leerSvc("1\n1 2.5 3 1 0 0 5\n"));
  assert.throws(() => leerSvc("1 \n1 2 3 1 0 0 5\n"));
  assert.throws(() => leerSvc("0\n"), /empty/);
  assert.equal(leerSvc("1\n1 2 3 1 0 0 5\n\n").lista.length, 2, "una línea vacía al final crea una segunda señal");
  assert.deepEqual(splitJava("1 2 "), ["1", "2"]);
  assert.throws(() => parseInt32("2147483648"));
});

// ───── Casos sintéticos ─────
function capturaSintetica() {
  let ahora = 1796300000000;
  const cap = new Captura({ ahora: () => ahora });
  cap.nuevaConexion("prueba");
  const enviar = (bytes, dtLlegada = 20) => { ahora += dtLlegada; cap.paquete(bytes, ahora); };
  return { cap, enviar, reloj: (v) => { ahora = v; } };
}

test("cambio automático de tarea por página: el trazo que empieza va entero a la tarea nueva", () => {
  const { cap, enviar } = capturaSintetica();
  const PB = 1796300005000; // reloj del bolígrafo: 5 s adelantado
  enviar(T.version()); enviar(T.estado(PB + 30));
  const defs = { "3.27.551.1": { id: "frase", nombre: "Frase" }, "3.27.551.2": { id: "espiral", nombre: "Espiral" } };
  cap.tareaParaPagina = (k) => defs[k] || null;
  cap.participanteActual = () => "P07";
  let ec = 0, t = PB + 1000;
  const trazoEn = (pag) => {
    enviar(Uint8Array.from([...T.bajada(ec++, t), ...T.pagina(ec++, 3, 27, 551, pag), ...T.punto(ec++, 23, 200, 10.5, 20.25)]));
    for (let i = 0; i < 5; i++) enviar(T.punto(ec++, 12, 300 + i, 10.5 + i, 20.25), 12);
    t += 23 + 12 * 5 + 21;
    enviar(T.subida(ec++, t, 6));
    t += 400;
  };
  const cambios = [];
  cap.on((e) => { if (e.kind === "cambio_tarea") cambios.push(e); });
  trazoEn(1);
  assert.equal(cap.tarea.def.id, "frase");
  trazoEn(1);
  trazoEn(2);
  assert.equal(cap.tarea.def.id, "espiral");
  assert.equal(cambios.length, 2);
  const frase = cambios[1].cerrada, espiral = cap.terminarTarea();
  assert.equal(frase.trazos.length, 2);
  assert.equal(espiral.trazos.length, 1);
  assert.equal(espiral.filas[0].tipo, "bajada", "la bajada del primer trazo pasó a la tarea nueva");
  assert.equal(frase.filas.filter((f) => f.tipo === "bajada").length, 2);
  for (const Tr of [frase, espiral]) comprobarTarea(Tr);
  const ex = exportarTarea(frase, { base: "b" });
  assert.equal(ex.svc.resumen.filas, 12 + 2, "12 puntos + 2 filas de aire");
});

test("tarea empezada con el bolígrafo apoyado: adopta el trazo entero; tarea vacía no da .svc", () => {
  const { cap, enviar } = capturaSintetica();
  const PB = 1796300005000;
  enviar(T.version()); enviar(T.estado(PB));
  let ec = 0;
  enviar(Uint8Array.from([...T.bajada(ec++, PB + 100), ...T.pagina(ec++, 3, 27, 551, 9), ...T.punto(ec++, 23, 200, 10, 20)]));
  const Tr = cap.empezarTarea({ id: "reloj", nombre: "Reloj" }, "P01");
  enviar(T.punto(ec++, 12, 210, 11, 20));
  enviar(T.subida(ec++, PB + 160, 2));
  cap.terminarTarea();
  assert.equal(Tr.trazos.length, 1);
  assert.equal(Tr.trazos[0].puntos.length, 2);
  comprobarTarea(Tr);
  const vacia = cap.empezarTarea({ id: "libre" }, "P01");
  cap.terminarTarea();
  assert.equal(exportarTarea(vacia, { base: "v" }).svc.texto, "");
});

test("puntos en el aire entre trazos: estado 0, presión 0, en orden", () => {
  const { cap, enviar } = capturaSintetica();
  const PB = 1796300005000;
  enviar(T.version()); enviar(T.estado(PB));
  const Tr = cap.empezarTarea({ id: "libre" }, "P01");
  let ec = 0;
  enviar(Uint8Array.from([...T.bajada(ec++, PB + 100), ...T.pagina(ec++, 3, 27, 551, 9), ...T.punto(ec++, 23, 200, 10, 20)]));
  enviar(T.punto(ec++, 12, 210, 11, 20));
  enviar(T.subida(ec++, PB + 160, 2));
  for (let i = 0; i < 3; i++) enviar(T.aire(15, 12 + i, 21));
  enviar(Uint8Array.from([...T.bajada(ec++, PB + 300), ...T.pagina(ec++, 3, 27, 551, 9), ...T.punto(ec++, 23, 200, 16, 20)]));
  enviar(T.subida(ec++, PB + 340, 1));
  cap.terminarTarea();
  const { ex, filas } = comprobarTarea(Tr);
  assert.equal(ex.svc.resumen.filas_aire_reales, 3);
  assert.deepEqual(filas.map((v) => v[3]), [1, 1, 0, 0, 0, 0, 0, 1]);
});

test("memoria sin conexión: bloques comprimidos leídos de las tramas, con bajada y subida", async () => {
  const { cap, enviar } = capturaSintetica();
  const PB = 1796300005000;
  enviar(T.version()); enviar(T.estado(PB));
  // Dos trazos en la página 7 de la libreta 551, guardados hace un día
  const ayer = PB - 86400000;
  const trazoBytes = (down, up, pts) => [...le(7, 4), ...le(down, 8), ...le(up, 8), 0, ...le(0xffffff, 4), ...le(pts.length, 2),
    ...pts.flatMap(([dt, f, x, y]) => [dt, ...le(f, 2), ...le(Math.floor(x), 2), ...le(Math.floor(y), 2), Math.round((x % 1) * 100),
      Math.round((y % 1) * 100), 80, 110, ...le(5, 2), 0, 0, 0])];
  const datos = Uint8Array.from([...trazoBytes(ayer, ayer + 80, [[23, 100, 10.25, 30.5], [12, 150, 10.75, 30.5], [12, 160, 11.25, 30.75]]),
    ...trazoBytes(ayer + 500, ayer + 560, [[23, 90, 20, 30], [12, 95, 20.5, 30]])]);
  const comp = zlib.deflateSync(datos);
  const cab = [...le(1, 2), 1, ...le(datos.length, 2), ...le(comp.length, 2), 2, ...[27, 0, 0, 3], ...le(551, 4), ...le(2, 2)];
  const bytes = trama(0x24, [...cab, ...comp]);
  cap.empezarMemoria("P02");
  for (let i = 0; i < bytes.length; i += 20) enviar(bytes.slice(i, i + 20), 2);
  const Tr = await cap.terminarMemoria();
  assert.equal(Tr.memoria.fuente, "tramas");
  assert.equal(Tr.trazos.length, 2);
  assert.deepEqual(Tr.trazos[0].puntos.map((p) => [p.x, p.y, p.f, p.tPen]),
    [[10.25, 30.5, 100, ayer + 23], [10.75, 30.5, 150, ayer + 35], [11.25, 30.75, 160, ayer + 47]]);
  assert.equal(Tr.trazos[0].tUp, ayer + 80);
  assert.equal(Tr.trazos[1].pagina, "3.27.551.7");
  const { filas } = comprobarTarea(Tr);
  assert.equal(filas.length, 3 + 2 + 2);
});

test("nombres de fichero", () => {
  assert.equal(slug("Pentágonos"), "pentagonos");
  assert.equal(slug("  Firma 2 (mano izq.) "), "firma-2-mano-izq");
  assert.equal(nombreBase("P01", "frase", new Date(2026, 11, 3, 10, 12, 30).getTime()), "P01_frase_20261203-1012");
});

test("ZIP: lo abre el zipfile de Python con los mismos contenidos", () => {
  const ent = [{ ruta: "P01/P01_frase.svc", datos: "2\n1 2 3 1 0 0 5\n4 5 6 1 0 0 7\n" }, { ruta: "P01/crudo/ñ.ndjson", datos: "{\"a\":1}\n" }];
  const f = path.join(SALIDA, "prueba.zip");
  fs.writeFileSync(f, crearZip(ent));
  const out = execFileSync("python3", ["-I", "-c",
    "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps({n: z.read(n).decode() for n in z.namelist()}))", f]).toString();
  assert.deepEqual(JSON.parse(out), Object.fromEntries(ent.map((e) => [e.ruta, e.datos])));
});

test("construirSvc sin desfase usa la hora del bolígrafo y lo avisa", () => {
  const { cap, enviar } = capturaSintetica();
  const Tr = cap.empezarTarea({ id: "libre" }, "P01");
  let ec = 0;
  enviar(Uint8Array.from([...T.bajada(ec++, 1796300005000), ...T.punto(ec++, 23, 200, 10, 20)]));
  enviar(T.subida(ec++, 1796300005050, 1));
  cap.terminarTarea();
  Tr.desfase = null;
  const ex = exportarTarea(Tr, { base: "s" });
  assert.ok(ex.meta.avisos.some((a) => /desfase/.test(a)));
  assert.equal(construirSvc(Tr).resumen.filas, 1);
});
