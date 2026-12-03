// Prueba de extremo a extremo en Chrome headless del modo de prueba (reproducción de grabaciones reales):
// dibuja, calcula las medidas y genera los ficheros, con la API de carpetas y con descargas.
// Uso: node pruebas/navegador.mjs [URL]   (sin URL, levanta un servidor local de public/)
// Chrome va con tope de memoria (systemd-run, MemoryMax) y perfil temporal dentro de pruebas/tmp/.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { RAIZ, GRABACIONES, leerNdjson, reproducir } from "./util.mjs";
import { leerSvc, tiempoSvcAnalytics } from "./lector_svc.mjs";
import { exportarTarea } from "../public/js/exportar.js";

process.env.TZ ||= "Europe/Madrid";
const TMP = path.join(RAIZ, "pruebas", "tmp");
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
const resultado = { url: null, comprobaciones: [] };
const ok = (texto) => { resultado.comprobaciones.push(texto); console.log(`  ✓ ${texto}`); };

class CDP {
  static async conectar(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    return new CDP(ws);
  }
  constructor(ws) {
    this.ws = ws; this.n = 0; this.pend = new Map(); this.oyentes = new Set();
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pend.has(msg.id)) {
        const { res, rej } = this.pend.get(msg.id);
        this.pend.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message}`)); else res(msg.result);
      } else for (const f of this.oyentes) f(msg);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.n;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pend.set(id, { res, rej }));
  }
}

async function arrancarChrome() {
  fs.mkdirSync(TMP, { recursive: true });
  const perfil = fs.mkdtempSync(path.join(TMP, "chrome-"));
  const puerto = 9300 + Math.floor(Math.random() * 500);
  const unidad = `neo-captura-chrome-${process.pid}`;
  const p = spawn("systemd-run", ["--user", "--scope", "-q", `--unit=${unidad}`, "-p", "MemoryMax=1500M", "-p", "MemorySwapMax=0",
    "google-chrome", "--headless=new", `--remote-debugging-port=${puerto}`, `--user-data-dir=${perfil}`, "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "--disable-gpu", "--disable-background-networking",
    "--disable-sync", "--metrics-recording-only", "--mute-audio", "--window-size=1366,900", "about:blank"],
  { stdio: "ignore" });
  let ver = null;
  for (let i = 0; i < 100 && !ver; i++) {
    await pausa(150);
    try { ver = await (await fetch(`http://127.0.0.1:${puerto}/json/version`)).json(); } catch { /* aún no */ }
  }
  if (!ver) throw new Error("Chrome no arrancó");
  const cerrar = () => {
    try { execFileSync("systemctl", ["--user", "stop", `${unidad}.scope`], { stdio: "ignore" }); } catch { /* ya parado */ }
    try { p.kill("SIGTERM"); } catch { /* nada */ }
    for (let i = 0; i < 20; i++) {
      try { fs.rmSync(perfil, { recursive: true, force: true }); break; } catch { execFileSync("sleep", ["0.3"]); }
    }
  };
  return { cdp: await CDP.conectar(ver.webSocketDebuggerUrl), cerrar };
}

async function arrancarServidor() {
  const puerto = 8700 + Math.floor(Math.random() * 200);
  const p = spawn("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=200M", "python3", "-I", "-m", "http.server",
    String(puerto), "--bind", "127.0.0.1", "--directory", path.join(RAIZ, "public")], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    await pausa(150);
    try { if ((await fetch(`http://127.0.0.1:${puerto}/`)).ok) break; } catch { /* aún no */ }
  }
  return { url: `http://127.0.0.1:${puerto}/`, cerrar: () => { try { p.kill("SIGTERM"); } catch { /* nada */ } } };
}

async function nuevaPagina(cdp, url, { sinCarpeta = false, descargas = null, guionExtra = null } = {}) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const errores = [], peticiones = [], dialogos = [];
  cdp.oyentes.add((m) => {
    if (m.sessionId !== s) return;
    if (m.method === "Runtime.exceptionThrown") errores.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errores.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error") errores.push(`${m.params.entry.source}: ${m.params.entry.text} ${m.params.entry.url || ""}`);
    if (m.method === "Network.requestWillBeSent") peticiones.push(m.params.request.url);
    if (m.method === "Page.javascriptDialogOpening") {
      dialogos.push(m.params.message);
      cdp.send("Page.handleJavaScriptDialog", { accept: true }, s);
    }
  });
  await cdp.send("Runtime.enable", {}, s);
  await cdp.send("Log.enable", {}, s);
  await cdp.send("Network.enable", {}, s);
  await cdp.send("Page.enable", {}, s);
  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Madrid" }, s);
  if (descargas) await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: descargas, eventsEnabled: true });
  const guion = sinCarpeta
    ? "try { delete window.showDirectoryPicker; delete Window.prototype.showDirectoryPicker; } catch (e) {} Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true });"
    // Sustituye el selector de carpeta (necesita un diálogo) por el sistema de ficheros privado del origen,
    // que tiene la misma API (FileSystemDirectoryHandle).
    : "window.showDirectoryPicker = async () => navigator.storage.getDirectory();";
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: guion }, s);
  if (guionExtra) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: guionExtra }, s);
  await cdp.send("Page.navigate", { url }, s);
  const ev = async (expr) => {
    const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, s);
    if (r.exceptionDetails) throw new Error(`${expr}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const esperar = async (expr, ms = 30000, que = expr) => {
    const fin = Date.now() + ms;
    while (Date.now() < fin) { try { if (await ev(expr)) return; } catch { /* aún no */ } await pausa(100); }
    throw new Error(`Tiempo agotado esperando: ${que}`);
  };
  await esperar("document.readyState === 'complete' && !!window.__neoCaptura", 20000, "carga de la página");
  return { s, ev, esperar, errores, peticiones, dialogos, cerrar: () => cdp.send("Target.closeTarget", { targetId }) };
}

async function foto(cdp, P, nombre) {
  if (!process.env.FOTOS) return;
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, P.s);
  fs.writeFileSync(path.join(TMP, `${nombre}.png`), Buffer.from(data, "base64"));
}

const texto = (id) => `document.getElementById(${JSON.stringify(id)}).textContent`;
const pixelesOscuros = `(() => { const c = document.getElementById('lienzo'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 120 && d[i+1] < 120 && d[i+2] < 120) n++; return n; })()`;

function comprobarSvc(svc, etiqueta) {
  assert.ok(svc.endsWith("\n") && !svc.includes("\r"));
  const lineas = svc.slice(0, -1).split("\n");
  assert.equal(Number(lineas[0]), lineas.length - 1, `${etiqueta}: primera línea`);
  for (const l of lineas.slice(1)) assert.match(l, /^-?\d+( -?\d+){6}$/, `${etiqueta}: fila`);
  const { n, lista } = leerSvc(svc);
  assert.equal(lista.length, 1); assert.equal(lista[0].totalLines, n);
  return lista[0];
}

async function escenarioCarpeta(cdp, url) {
  console.log("Escenario 1: carpeta elegida (API File System Access), ejemplo a 100×");
  const P = await nuevaPagina(cdp, url);
  // Navegador sin bolígrafo: el SDK web se carga igualmente (con la CSP de la página) y no hay errores.
  const bt = await P.ev("!!navigator.bluetooth");
  if (bt) { await P.esperar("!!window.__neoCaptura.boli.sdk", 20000, "carga del SDK"); ok("el SDK web de NeoLAB se importa con la CSP de la página"); }
  await P.ev(`(async () => { const r = await navigator.storage.getDirectory(); for await (const k of r.keys()) await r.removeEntry(k, { recursive: true }); })()`);
  assert.equal(await P.ev(texto("btnConectar")), "Conectar bolígrafo");
  assert.equal(await P.ev("document.querySelector('footer').textContent.trim()"), "Dudas: info@weshearn.com");
  assert.ok(!(await P.ev("document.body.innerText")).match(/\bboli\b/i), "ningún «boli» en los textos visibles");
  ok("textos: «Conectar bolígrafo», pie «Dudas: info@weshearn.com», sin «boli»");
  await P.ev(`(() => { const i = document.getElementById('participante'); i.value = 'P01'; i.dispatchEvent(new Event('input')); })()`);
  await P.ev("document.getElementById('btnEjemplo').click()");
  await P.esperar(`/1\\.?959 paquetes/.test(${texto("grabacionTexto")})`, 15000, "carga del ejemplo");
  await P.ev("document.getElementById('velocidad').value = '100'");
  await P.ev("document.getElementById('btnEmpezar').click()");
  await P.esperar("window.__neoCaptura.captura.tarea && window.__neoCaptura.repro.activo", 10000, "tarea en curso");
  // Durante la reproducción: medidas en directo
  await P.esperar(`${texto("mTrazos")} === '1' && Number(${texto("mPps")}) > 30`, 20000, "puntos por segundo en directo");
  const enDirecto = await P.ev(`({ pps: ${texto("mPps")}, presion: ${texto("mPresion")}, barra: document.getElementById('mPresionBarra').style.width, vel: ${texto("mVel")}, pagina: ${texto("mPagina")}, crono: ${texto("crono")} })`);
  assert.ok(Number(enDirecto.pps) >= 30 && Number(enDirecto.pps) <= 120, `puntos/s ${enDirecto.pps}`);
  assert.ok(Number(enDirecto.presion) > 0 && Number(enDirecto.presion) <= 852, `presión ${enDirecto.presion}`);
  assert.ok(parseFloat(enDirecto.barra) > 0, "barra de presión");
  assert.match(enDirecto.vel, /^\d[\d.]* mm\/s$/);
  assert.equal(enDirecto.pagina, "3.27.551.1");
  await foto(cdp, P, "1_en_directo");
  ok(`medidas en directo: ${enDirecto.pps} puntos/s, presión ${enDirecto.presion}, ${enDirecto.vel}, página ${enDirecto.pagina}, crono ${enDirecto.crono}`);
  await P.esperar("window.__neoCaptura.repro.estado === 'terminado'", 60000, "fin de la reproducción");
  await pausa(400);
  const oscuros = await P.ev(pixelesOscuros);
  assert.ok(oscuros > 2000, `el lienzo dibuja (${oscuros} píxeles oscuros)`);
  ok(`el lienzo dibuja el trazo (${oscuros} píxeles oscuros)`);
  const fin = await P.ev(`({ trazos: ${texto("mTrazos")}, puntos: ${texto("mPuntos")}, img: ${texto("mImagenes")}, imgDe: ${texto("mImagenesDe")}, apoyado: ${texto("mApoyado")}, levantado: ${texto("mLevantado")} })`);
  assert.deepEqual([fin.trazos, fin.puntos.replace(".", ""), fin.img], ["1", "1947 puntos", "179"]);
  assert.equal(fin.apoyado, "25,8 s");
  ok(`al terminar: ${fin.trazos} trazo, ${fin.puntos}, ${fin.img} imágenes sin leer (${fin.imgDe}), apoyado ${fin.apoyado}`);
  await P.ev("document.getElementById('btnTerminar').click()");
  await P.esperar("document.querySelector('#listaGuardado .nombre')", 15000, "registro de guardado");
  await foto(cdp, P, "2_guardado");
  const reg = await P.ev("document.getElementById('listaGuardado').innerText");
  assert.match(reg, /P01_frase_20261203-1337/);
  assert.match(reg, /guardado en/);
  const ficheros = await P.ev(`(async () => {
    const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle('P01'); const out = {};
    const leer = async (dir, pre) => { for await (const [k, h] of dir.entries()) { if (h.kind === 'file') out[pre + k] = await (await h.getFile()).text(); else await leer(h, pre + k + '/'); } };
    await leer(d, ''); return out; })()`);
  const nombres = Object.keys(ficheros).sort();
  assert.deepEqual(nombres, ["P01_frase_20261203-1337.csv", "P01_frase_20261203-1337.json", "P01_frase_20261203-1337.svc", "crudo/P01_frase_20261203-1337_paquetes.ndjson"]);
  ok(`ficheros en la carpeta P01/: ${nombres.join(", ")}`);
  const sv = comprobarSvc(ficheros["P01_frase_20261203-1337.svc"], "navegador");
  // El mismo .svc que el escritor en Node sobre la misma grabación
  const { tareas } = reproducir(leerNdjson(path.join(RAIZ, "public", "ejemplo", "circulo_2026-12-03.ndjson")));
  const ref = exportarTarea(tareas[0], { base: "P01_frase_20261203-1337" });
  assert.equal(ficheros["P01_frase_20261203-1337.svc"], ref.svc.texto, "el .svc del navegador es idéntico al de Node");
  ok(`el .svc (${sv.totalLines} filas) lo acepta el lector de SVC ANALYTICS y es idéntico al generado en Node`);
  const meta = JSON.parse(ficheros["P01_frase_20261203-1337.json"]);
  assert.equal(meta.participante, "P01"); assert.equal(meta.svc.unidades_por_mm, 200); assert.equal(meta.boligrafo.firmware, "1.02");
  assert.ok(meta.reproduccion?.fichero);
  const csv = ficheros["P01_frase_20261203-1337.csv"].trim().split("\n");
  assert.equal(csv.length - 1, tareas[0].filas.length);
  const crudo = ficheros["crudo/P01_frase_20261203-1337_paquetes.ndjson"].trim().split("\n");
  assert.equal(crudo.length, 1959);
  ok(`JSON (desfase ${meta.reloj.desfase_ms} ms, firmware ${meta.boligrafo.firmware}), CSV (${csv.length - 1} filas) y paquetes crudos (${crudo.length})`);
  // Recargar: recuerda la carpeta (IndexedDB) y la lista de tareas
  await P.ev("location.reload()");
  await P.esperar("document.readyState === 'complete' && !!window.__neoCaptura", 20000, "recarga");
  await P.esperar(`${texto("carpetaTexto")}.startsWith('Carpeta')`, 5000, "carpeta recordada");
  assert.equal(await P.ev("document.getElementById('participante').value"), "", "el código de participante no se recuerda");
  ok("tras recargar, recuerda la carpeta pero no el código de participante");
  const fuera = P.peticiones.filter((u) => !u.startsWith(new URL(url).origin) && !u.startsWith("data:") && !u.startsWith("blob:"));
  assert.deepEqual(fuera, [], "ninguna petición a otros servidores");
  ok(`${P.peticiones.length} peticiones, todas al mismo origen`);
  assert.deepEqual(P.errores, [], "sin errores en la consola");
  ok("sin errores en la consola");
  await P.cerrar();
}

async function escenarioDescargas(cdp, url) {
  const g = path.join(GRABACIONES["2026-12-02"], "paquetes_crudos.ndjson");
  if (!fs.existsSync(g)) { console.log("Escenario 2 omitido: no está la grabación del 2-12-2026"); return; }
  console.log("Escenario 2: sin API de carpetas (descargas), grabación del 2-12-2026 a 20×, dos tareas y ZIP");
  const dir = fs.mkdtempSync(path.join(TMP, "descargas-"));
  const P = await nuevaPagina(cdp, url, { sinCarpeta: true, descargas: dir });
  assert.equal(await P.ev("typeof window.showDirectoryPicker"), "undefined");
  await P.ev(`(() => { const i = document.getElementById('participante'); i.value = 'T-07'; i.dispatchEvent(new Event('input')); })()`);
  const { root } = await cdp.send("DOM.getDocument", {}, P.s);
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#ficheroGrabacion" }, P.s);
  await cdp.send("DOM.setFileInputFiles", { nodeId, files: [g] }, P.s);
  await P.esperar(`/6\\.?234 paquetes/.test(${texto("grabacionTexto")})`, 15000, "carga de la grabación");
  ok("grabación cargada desde un fichero (6.234 paquetes)");
  await P.ev("document.getElementById('velocidad').value = '20'");
  await P.ev("document.getElementById('btnEmpezar').click()");
  await P.esperar("window.__neoCaptura.repro.progreso > 0.4", 60000, "mitad de la reproducción");
  await P.ev("document.getElementById('btnTerminar').click()");
  await P.esperar("!window.__neoCaptura.captura.tarea", 5000);
  await P.esperar(`${texto("tareaNombre")} === 'Espiral'`, 10000, "pasa sola a la tarea siguiente");
  await P.ev("document.getElementById('btnEmpezar').click()");
  await P.esperar("window.__neoCaptura.repro.estado === 'terminado'", 90000, "fin de la reproducción");
  await P.ev("document.getElementById('btnTerminar').click()");
  await P.esperar("document.querySelectorAll('#listaGuardado .nombre').length === 2", 15000, "dos tareas guardadas");
  await pausa(2500);
  const bajados = fs.readdirSync(dir).filter((f) => !f.endsWith(".crdownload")).sort();
  assert.equal(bajados.filter((f) => /^T-07_frase_20261202-13\d\d\.(svc|csv|json)$/.test(f)).length, 3, bajados.join(", "));
  assert.equal(bajados.filter((f) => /^T-07_espiral_20261202-13\d\d\.(svc|csv|json)$/.test(f)).length, 3, bajados.join(", "));
  ok(`descargados: ${bajados.join(", ")}`);
  let puntos = 0;
  for (const f of bajados.filter((x) => x.endsWith(".svc"))) {
    const sv = comprobarSvc(fs.readFileSync(path.join(dir, f), "utf8"), f);
    puntos += sv.estado.filter((e) => e === 1).length;
    ok(`${f}: ${sv.totalLines} filas; SVC ANALYTICS daría ${tiempoSvcAnalytics(sv, 1)} ms en el papel y ${tiempoSvcAnalytics(sv, 0)} ms en el aire`);
  }
  assert.ok(puntos > 4000 && puntos <= 5916, `puntos en los .svc: ${puntos}`);
  await P.ev("document.getElementById('btnZip').click()");
  let zip = null;
  for (let i = 0; i < 40 && !zip; i++) { await pausa(200); zip = fs.readdirSync(dir).find((f) => f.endsWith(".zip")); }
  assert.ok(zip, "ZIP descargado");
  const lista = JSON.parse(execFileSync("python3", ["-I", "-c", "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print(json.dumps(sorted(z.namelist())))", path.join(dir, zip)]).toString());
  assert.equal(lista.length, 8);
  assert.ok(lista.every((n) => n.startsWith("T-07/")));
  ok(`ZIP válido con ${lista.length} ficheros (incluidos los paquetes crudos)`);
  assert.deepEqual(P.errores, [], "sin errores en la consola");
  ok("sin errores en la consola");
  await P.cerrar();
  fs.rmSync(dir, { recursive: true, force: true });
}

async function escenarioSinBluetooth(cdp, url) {
  console.log("Escenario 3: navegador sin Web Bluetooth (como Firefox o Safari)");
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId: s } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, s);
  await cdp.send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0" }, s);
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: "Object.defineProperty(Navigator.prototype, 'bluetooth', { get: () => undefined, configurable: true });" }, s);
  await cdp.send("Page.navigate", { url }, s);
  let v = null;
  for (let i = 0; i < 100; i++) {
    await pausa(100);
    const r = await cdp.send("Runtime.evaluate", { expression: "({ b: document.getElementById('avisoNavegador')?.hidden === false ? document.getElementById('avisoNavegador').textContent : null, d: document.getElementById('btnConectar')?.disabled })", returnByValue: true }, s);
    if (r.result.value?.b) { v = r.result.value; break; }
  }
  assert.ok(v && /Firefox no tiene Web Bluetooth/.test(v.b) && v.d, JSON.stringify(v));
  ok(`mensaje: «${v.b.slice(0, 90)}…» y botón de conectar desactivado`);
  await cdp.send("Target.closeTarget", { targetId });
}

// ───── Escenario 4: bolígrafo falso por GATT con el SDK real ─────
function desescapar(bytes) {
  const tramas = [];
  let buf = null, esc = false;
  for (const b of bytes) {
    if (b === 0xc0) { buf = []; esc = false; continue; }
    if (buf === null) continue;
    if (b === 0xc1) { tramas.push(buf); buf = null; continue; }
    if (b === 0x7d && !esc) { esc = true; continue; }
    if (esc) { buf.push(b ^ 0x20); esc = false; continue; }
    buf.push(b);
  }
  return tramas;
}
const u64 = (d, i) => Number(Buffer.from(d.slice(i, i + 8)).readBigUInt64LE());
const u16 = (d, i) => d[i] | (d[i + 1] << 8);

function datosBoliFalso() {
  const c3 = leerNdjson(path.join(RAIZ, "public", "ejemplo", "circulo_2026-12-03.ndjson"));
  const g2 = path.join(GRABACIONES["2026-12-02"], "paquetes_crudos.ndjson");
  const paquetes = fs.existsSync(g2) ? leerNdjson(g2).filter((p) => p.tarea === "frase") : c3;
  const trazos = [];
  let actual = null;
  for (const p of paquetes) {
    const tramas = desescapar(Buffer.from(p.hex, "hex"));
    const cmds = tramas.map((t) => t[0]);
    if (cmds[0] === 0x69 && cmds.filter((c) => c === 0x69).length === 1) actual = { t0: p.t, notificaciones: [], bajada: u64(tramas[0], 4) };
    else if (cmds.includes(0x69)) { actual = null; continue; }
    if (!actual) continue;
    actual.notificaciones.push({ dt: Math.round(p.t - actual.t0), tramas });
    const iu = cmds.indexOf(0x6a);
    if (iu >= 0) {
      if (iu === cmds.length - 1) trazos.push({ n: trazos.length + 1, notificaciones: actual.notificaciones, duracion: u64(tramas[iu], 4) - actual.bajada });
      actual = null;
    }
  }
  const puntosDe = (tr) => tr.notificaciones.flatMap((n) => n.tramas).filter((t) => t[0] === 0x6c);
  const elegidos = trazos.slice(0, 8);
  const ayer = new Date(); ayer.setDate(ayer.getDate() - 1); ayer.setHours(10, 0, 0, 0);
  const memoria = elegidos.slice(6, 8).map((tr, i) => {
    const d = puntosDe(tr).map((t) => { const x = t.slice(3); return [x[1], u16(x, 2), u16(x, 4) + x[8] * 0.01, u16(x, 6) + x[9] * 0.01, x[10], x[11], u16(x, 12)]; });
    const bajada = ayer.getTime() + i * 2000;
    return { pagina: 7, bajada, subida: bajada + tr.duracion, puntos: d };
  });
  return {
    datos: { version: c3[0].hex, estado: c3[1].hex, trazos: elegidos.slice(0, 6), memoria: { trazos: memoria } },
    puntosPorTrazo: elegidos.slice(0, 6).map((tr) => puntosDe(tr).length),
    puntosMemoria: memoria.reduce((a, s) => a + s.puntos.length, 0),
  };
}

async function leerOpfs(P, carpeta) {
  return P.ev(`(async () => {
    const r = await navigator.storage.getDirectory(); const d = await r.getDirectoryHandle(${JSON.stringify(carpeta)}); const out = {};
    const leer = async (dir, pre) => { for await (const [k, h] of dir.entries()) { if (h.kind === 'file') out[pre + k] = await (await h.getFile()).text(); else await leer(h, pre + k + '/'); } };
    await leer(d, ''); return out; })()`);
}

async function escenarioBoliFalso(cdp, url) {
  console.log("Escenario 4: bolígrafo falso por GATT (SDK web real): conexión, ajustes, desconexión a mitad de tarea, reconexión y memoria");
  const { datos, puntosPorTrazo, puntosMemoria } = datosBoliFalso();
  const guion = fs.readFileSync(path.join(RAIZ, "pruebas", "boligrafo_falso.js"), "utf8").replace("__DATOS__", JSON.stringify(datos));
  const P = await nuevaPagina(cdp, url, { guionExtra: guion });
  await P.ev(`(async () => { const r = await navigator.storage.getDirectory(); for await (const k of r.keys()) await r.removeEntry(k, { recursive: true }); })()`);
  try { await P.esperar("!!window.__neoCaptura.boli.sdk", 20000, "carga del SDK"); } catch (e) {
    console.log(await P.ev("import('/vendor/web_pen_sdk/web_pen_sdk.js').then((m) => Object.keys(m).join(',')).catch((e) => 'ERROR ' + (e.stack || e))"), P.errores);
    throw e;
  }
  ok("con Web Bluetooth, el SDK web de NeoLAB se precarga con la CSP de la página");
  await P.ev(`(() => { const i = document.getElementById('participante'); i.value = 'P02'; i.dispatchEvent(new Event('input')); })()`);
  await P.ev("document.getElementById('btnConectar').click()");
  await P.esperar(`${texto("estadoTexto")} === 'Bolígrafo conectado'`, 40000, "conexión");
  const f = await P.ev("({ st: window.__boliFalso.st, filtros: window.__boliFalso.filtros, ordenes: window.__boliFalso.ordenes, info: document.getElementById('infoBoli').textContent, reloj: document.getElementById('infoReloj').textContent, aviso: document.getElementById('avisoTexto').textContent })");
  assert.deepEqual(f.filtros, { filters: [{ services: [0x19f1] }, { services: ["4f99f138-9d53-5bfa-9e50-b147491afe68"] }] });
  assert.deepEqual(f.st, { hover: 0, offline: 0, ds: 0, bateria: 77 }, "down sampling y guardado sin conexión desactivados");
  assert.match(f.info, /Neosmartpen_M1\+ \(NWP-F55\) · firmware 1\.02 · batería 77 %/);
  assert.match(f.reloj, /^reloj del bolígrafo \+(4,9\d|5,0\d) s$/);
  assert.match(f.aviso, /memoria del bolígrafo/);
  ok(`conectado con el SDK: ${f.info}; ${f.reloj}; down sampling y memoria sin conexión desactivados (órdenes ${f.ordenes.map((c) => c.toString(16)).join(" ")})`);
  await P.ev("document.getElementById('btnEmpezar').click()");
  await P.esperar("!!window.__neoCaptura.captura.tarea", 10000, "tarea en curso");
  await P.ev("window.__boliFalso.trazos(0, 3)");
  await P.esperar(`${texto("mTrazos")} === '3'`, 10000, "3 trazos en directo");
  ok(`3 trazos en directo (${puntosPorTrazo.slice(0, 3).join(" + ")} puntos)`);
  await P.ev("window.__boliFalso.cortar()");
  await P.esperar(`${texto("estadoTexto")} === 'Bolígrafo desconectado'`, 10000, "desconexión");
  const aviso = await P.ev(texto("avisoTexto"));
  assert.match(aviso, /vuelve a elegirlo en la lista/);
  assert.ok(await P.ev("!!window.__neoCaptura.captura.tarea"), "la tarea sigue abierta");
  await foto(cdp, P, "3_desconexion");
  ok(`desconexión: «${aviso.slice(0, 80)}…»`);
  await P.ev("document.getElementById('btnConectar').click()");
  await P.esperar(`${texto("estadoTexto")} === 'Bolígrafo conectado'`, 40000, "reconexión");
  await P.ev("window.__boliFalso.trazos(3, 6)");
  await P.esperar(`${texto("mTrazos")} === '6'`, 10000, "6 trazos");
  ok("reconectado eligiendo un dispositivo nuevo; la tarea sigue y suma 6 trazos");
  const envios = await P.ev("window.__boliFalso.envios");
  await P.ev("document.getElementById('btnTerminar').click()");
  await P.esperar("document.querySelector('#listaGuardado .nombre')", 15000, "guardado");
  const fich = await leerOpfs(P, "P02");
  const nsvc = Object.keys(fich).find((k) => k.endsWith(".svc"));
  assert.match(nsvc, /^P02_frase_\d{8}-\d{4}\.svc$/);
  const sv = comprobarSvc(fich[nsvc], nsvc);
  const total = puntosPorTrazo.reduce((a, b) => a + b, 0);
  assert.equal(sv.estado.filter((e) => e === 1).length, total, "todos los puntos, también el primero de cada trazo");
  assert.equal(sv.estado.filter((e) => e === 0).length, 2 * 5);
  const meta = JSON.parse(fich[nsvc.replace(".svc", ".json")]);
  assert.ok(Math.abs(meta.reloj.desfase_ms - 5000) < 80, `desfase ${meta.reloj.desfase_ms}`);
  assert.equal(meta.boligrafo.conexiones.length, 2);
  assert.deepEqual(meta.boligrafo.conexiones[0].ajustes_al_conectar, { down_sampling: true, guardado_sin_conexion: true, hover: false });
  assert.deepEqual(meta.boligrafo.conexiones[0].ajustes_aplicados, { down_sampling: false, guardado_sin_conexion: false, hover: false });
  // t del .svc = hora del ordenador: la bajada del primer trazo, en ms desde las 00:00
  const m0 = new Date(envios[0].ordenador); m0.setHours(0, 0, 0, 0);
  const esperado = envios[0].bajada_boli - 5000 - m0.getTime();
  assert.ok(Math.abs(sv.t[0] - esperado) < 150, `t del primer punto ${sv.t[0]} frente a ${esperado}`);
  ok(`.svc con ${total} puntos de 2 conexiones (${sv.totalLines} filas), desfase medido ${meta.reloj.desfase_ms} ms (real 5000), t corregida a la hora del ordenador (${sv.t[0] - esperado} ms de diferencia)`);
  // Página Ncode asociada a una tarea: escribir en ella abre la tarea sola
  await P.ev("document.getElementById('btnEditarTareas').click()");
  await P.ev("[...document.querySelectorAll('#listaTareas li')][1].querySelector('.fila-pag button').click()");
  await P.ev("document.getElementById('btnEditarTareas').click()");
  assert.equal(await P.ev("document.querySelectorAll('#listaTareas li')[1].querySelector('.pag')?.textContent"), "3.27.551.22");
  await P.ev("document.getElementById('autoPagina').click()");
  await P.ev("window.__boliFalso.trazos(0, 1)");
  await P.esperar("window.__neoCaptura.captura.tarea?.def.id === 'espiral'", 10000, "cambio automático a «Espiral»");
  assert.equal(await P.ev(texto("tareaNombre")), "Espiral");
  await P.ev("document.getElementById('btnTerminar').click()");
  await P.esperar("document.querySelectorAll('#listaGuardado .nombre').length === 2", 15000, "guardado de «Espiral»");
  const fe = await leerOpfs(P, "P02");
  const ne = Object.keys(fe).find((k) => /^P02_espiral_\d{8}-\d{4}\.svc$/.test(k));
  assert.ok(ne, Object.keys(fe).join(", "));
  assert.equal(comprobarSvc(fe[ne], ne).estado.filter((e) => e === 1).length, puntosPorTrazo[0], "el trazo entero, también la bajada");
  ok(`página 3.27.551.22 asociada a «Espiral» con «Usar la actual»: al escribir en ella empieza sola y guarda ${ne}`);
  // Memoria del bolígrafo
  await P.ev("document.getElementById('btnMemoria').click()");
  await P.esperar(`/borrada del bolígrafo/.test(${texto("avisoTexto")})`, 30000, "descarga y borrado de la memoria");
  assert.equal(P.dialogos.length, 1);
  const fm = await leerOpfs(P, "P02");
  const nm = Object.keys(fm).find((k) => /^P02_memoria_\d{8}-\d{4}\.svc$/.test(k));
  assert.ok(nm, Object.keys(fm).join(", "));
  const svm = comprobarSvc(fm[nm], nm);
  const mm = JSON.parse(fm[nm.replace(".svc", ".json")]);
  assert.equal(mm.memoria.fuente, "tramas");
  assert.equal(mm.memoria.puntos_tramas, puntosMemoria);
  assert.equal(mm.memoria.puntos_sdk, puntosMemoria, "el SDK y nuestro lector leen los mismos puntos de la memoria");
  assert.equal(svm.estado.filter((e) => e === 1).length, puntosMemoria);
  assert.deepEqual(await P.ev("window.__boliFalso.notas"), []);
  ok(`memoria: ${puntosMemoria} puntos en 2 trazos (los mismos que lee el SDK), guardada en ${nm} y borrada del bolígrafo tras confirmarlo`);
  assert.deepEqual(P.errores, [], "sin errores en la consola");
  ok("sin errores en la consola");
  await P.cerrar();
}

const url = process.argv[2];
const chrome = await arrancarChrome();
const servidor = url ? null : await arrancarServidor();
try {
  resultado.url = url || servidor.url;
  console.log(`Probando ${resultado.url}`);
  if (!process.env.SOLO4) await escenarioCarpeta(chrome.cdp, resultado.url);
  if (!process.env.SOLO4) await escenarioDescargas(chrome.cdp, resultado.url);
  if (!process.env.SOLO4) await escenarioSinBluetooth(chrome.cdp, resultado.url);
  await escenarioBoliFalso(chrome.cdp, resultado.url);
  console.log(`\nTODO BIEN: ${resultado.comprobaciones.length} comprobaciones`);
} catch (e) {
  console.error("\nFALLO:", e);
  process.exitCode = 1;
} finally {
  chrome.cerrar();
  servidor?.cerrar();
}
