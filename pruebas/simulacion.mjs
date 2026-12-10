// Prueba de la interfaz en Chrome sin bolígrafo: SDK falso que responde como el bolígrafo, tramas reales de una
// grabación (pruebas/datos → boli_investigacion/medicion) y memoria sin conexión con el formato real (bloque 0x24).
// Uso: servir la raíz del repositorio, abrir /public/index.html y en la consola:
//   (await import("/pruebas/simulacion.mjs")).ejecutar()
import { crearLector, crearCaptura, leerMemoria, generarSvc, generarCsv, generarJson } from "/public/app.js";

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const le = (n, bytes) => Array.from({ length: bytes }, (_, k) => Number((BigInt(n) >> BigInt(8 * k)) & 0xffn));
const trama = (cuerpo) => Uint8Array.from([0xc0, ...cuerpo.flatMap((b) => (b === 0xc0 || b === 0xc1 || b === 0x7d ? [0x7d, b ^ 0x20] : [b])), 0xc1]);
const $ = (id) => document.getElementById(id);

async function bloqueMemoria(trazos) { // [[bajada, [[dt, p, x, y], …]], …] en la página 3.27.551.22
  const carga = [];
  for (const [bajada, puntos] of trazos) {
    const subida = bajada + puntos.reduce((s, q) => s + q[0], 0) + 20;
    carga.push(...le(22, 4), ...le(bajada, 8), ...le(subida, 8), 0, ...le(0, 4), ...le(puntos.length, 2));
    for (const [dt, p, x, y] of puntos)
      carga.push(dt, ...le(p, 2), ...le(Math.floor(x), 2), ...le(Math.floor(y), 2), Math.round((x % 1) * 100), Math.round((y % 1) * 100), 50, 120, ...le(143, 2), 0, 0, 0);
  }
  const z = [...new Uint8Array(await new Response(new Blob([Uint8Array.from(carga)]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer())];
  const datos = [...le(1, 2), 1, ...le(carga.length, 2), ...le(z.length, 2), 2, ...le(27, 3), 3, ...le(551, 4), ...le(trazos.length, 2), ...z];
  return [trama([0xa3, 0, ...le(4, 2), ...le(trazos.length, 4)]), trama([0x24, ...le(datos.length, 2), ...datos])];
}

function crearBoli() {
  const b = { memoria: [], responde: true, cuelgaDescarga: false, conexiones: 0, desconexiones: 0, borrados: 0, ordenes: [] };
  b.dispositivo = { name: "Neosmartpen_M1+", id: "sim", gatt: { connected: false, disconnect: () => { b.desconexiones++; } } };
  const cb = (tipo, args) => H.messageCallback?.("00:00", tipo, args);
  const H = {
    pens: [], connectingQueue: [], messageCallback: null, dotCallback: null, debugMode() {},
    connectDevice(device) {
      b.conexiones++;
      if (!b.responde) return;
      setTimeout(() => {
        const c = {
          device,
          mClientV2: { ReqSetupDownSampling: (v) => b.ordenes.push(`downsampling ${v}`) },
          SetOfflineDataEnable: (v) => b.ordenes.push(`sin conexión ${v}`),
          RequestPenStatus: () => { // estado: hora del bolígrafo = hora de llegada (desfase 0), guardado sin conexión activado
            const d = [0, 0, 0, ...le(Date.now(), 8), 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
            setTimeout(() => globalThis.neoPaquete(trama([0x84, 0, ...le(d.length, 2), ...d]), Date.now()), 20);
          },
          RequestOfflineNoteList: () => setTimeout(() => cb(48, b.memoria.length ? [{ Section: 3, Owner: 27, Note: 551 }] : []), 30),
          RequestOfflineData: async () => {
            if (b.cuelgaDescarga) return;
            for (const t of await bloqueMemoria(b.memoria)) globalThis.neoPaquete(t, Date.now());
            cb(51, 100);
          },
          RequestOfflineDelete: (s, o, notas) => { b.borrados++; b.ordenes.push(`borrar ${s}.${o} ${notas}`); b.memoria = []; setTimeout(() => cb(165, { Result: true }), 20); },
          InputPassword: () => {},
        };
        H.pens.push(c);
        cb(1);
      }, 50);
    },
  };
  b.desconectar = () => cb(4);
  globalThis.neoSdk = { PenHelper: H };
  navigator.bluetooth.requestDevice = async () => b.dispositivo;
  navigator.bluetooth.getAvailability = async () => true;
  return b;
}

export async function ejecutar() {
  const res = [];
  const ok = (cond, msg) => res.push(`${cond ? "OK   " : "FALLO"} ${msg}`);
  const hasta = async (cond, ms = 10000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) return false; await espera(50); } return true; };
  const estado = () => $("estado").textContent, aviso = () => $("aviso").textContent, puntos = () => $("lienzo").title;
  const ficheros = {}, dialogos = [];
  let blob = null; // las descargas se quedan aquí en vez de ir a la carpeta de descargas
  URL.createObjectURL = (b) => { blob = b; return "blob:prueba"; };
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = function () { if (this.download) ficheros[this.download] = blob; };
  const guardar = async (formato) => { $("formato").value = formato; $("guardar").click(); };
  let responder = true;
  globalThis.confirm = (m) => { dialogos.push(m); return responder; };
  if (localStorage.getItem("neoCapturaGuardados")) return ["ERROR: ejecutar en una página recién cargada tras localStorage.clear()"];
  const boli = crearBoli();
  const conectar = async () => { $("conectar").click(); return hasta(() => $("conectar").hidden && $("estado").classList.contains("conectado")); };
  const lineas = (await (await fetch("/pruebas/datos/2026-12-03_133656/paquetes_crudos.ndjson")).text()).split("\n").filter((l) => l.trim());
  const escribir = () => { for (const l of lineas) { const { t, hex } = JSON.parse(l); globalThis.neoPaquete(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), t); } };
  const MEM = [[1796315000000, [[0, 300, 20.46, 58.6], [12, 400, 20.5, 58.7], [11, 420, 20.6, 58.8]]], [1796315001000, [[0, 250, 30.01, 60.99], [12, 260, 30.2, 61]]]];
  const MEM2 = [[1796316000000, [[0, 310, 40.1, 70.2], [12, 330, 40.3, 70.4]]]];

  ok(estado() === "Sin conectar" && $("guardar").disabled && !$("conectar").hidden, "inicio: sin conectar, Guardar desactivado");

  // 1. Conectar con algo en la memoria: se descarga sola y aparece.
  boli.memoria = MEM;
  ok(await conectar(), "conecta");
  ok(boli.desconexiones >= 1, "antes de conectar corta cualquier intento anterior");
  ok(await hasta(() => puntos() === "5 puntos"), `memoria descargada sola al conectar (${puntos()})`);
  ok(/Descargado de la memoria del bolígrafo: 2 trazos/.test(aviso()), `aviso: ${aviso()}`);
  ok(boli.ordenes.slice(0, 2).join() === "downsampling false,sin conexión true", `ajustes: ${boli.ordenes.slice(0, 2)}`);
  ok(!$("guardar").disabled && $("conectar").hidden, "Guardar activado y Conectar oculto");

  // 1b. Reconectar con esa memoria en pantalla sin guardar: ni se repite ni se borra del bolígrafo.
  boli.desconectar();
  ok(await conectar(), "reconecta con la memoria en pantalla");
  ok(await hasta(() => /: 0 trazos/.test(aviso())), `aviso: ${aviso()}`);
  ok(puntos() === "5 puntos" && boli.borrados === 0, `ni se repite ni se borra (${puntos()}, ${boli.borrados} borrados)`);

  // 2. Escribir conectado: todo aparece (tramas reales: 1 trazo, 1947 puntos).
  escribir();
  ok(puntos() === "1952 puntos", `tras escribir: ${puntos()}`);
  ok(!$("paginas").hidden && /de 2$/.test($("pagina").textContent), `dos páginas en el visor: ${$("pagina").textContent}`);

  // 3. Guardar: un fichero por formato, iguales a los que da la capa de datos con lo mismo; la pantalla no se borra.
  // El _metadatos.json y el _puntos.svc no cuentan como guardado; el _puntos.csv sí, y borra la memoria del bolígrafo.
  await guardar("_metadatos.json"); await guardar("_puntos.svc");
  ok(boli.borrados === 0, "el _metadatos.json y el _puntos.svc no borran la memoria del bolígrafo");
  responder = false; $("descartar").click(); responder = true;
  ok(dialogos.length === 1 && puntos() === "1952 puntos", "«Nueva grabación» pregunta si falta el _puntos.csv");
  await guardar("_puntos.csv");
  ok(await hasta(() => /Memoria del bolígrafo borrada/.test(aviso())), `guardado: ${aviso()}`);
  const nombres = Object.keys(ficheros).sort(), base = nombres[0]?.slice(0, 19);
  ok(nombres.length === 3 && nombres.every((n) => n.startsWith(base) && /^neo_\d{8}-\d{6}(_puntos\.csv|_puntos\.svc|_metadatos\.json)$/.test(n)), `ficheros: ${nombres}`);
  for (const n of nombres) ficheros[n] = await ficheros[n].text();
  const c = crearCaptura(); const lector = crearLector(c.evento);
  for (const l of lineas) { const { t, hex } = JSON.parse(l); lector(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), t); }
  const m = crearCaptura(); const lm = crearLector(m.evento); for (const t of await bloqueMemoria(MEM)) lm(t, 0);
  const esperado = [...c.trazos, ...(await leerMemoria(m.bloques))].filter((tr) => tr.puntos.length || tr.errores.length).sort((a, b) => a.tBajada - b.tBajada);
  const svc = ficheros[`${base}_puntos.svc`], csv = ficheros[`${base}_puntos.csv`], json = JSON.parse(ficheros[`${base}_metadatos.json`]);
  ok(json.fichero === `${base}_puntos.svc`, `el .json nombra el .svc: ${json.fichero}`);
  const difiere = (x, y) => { const X = x.split("\n"), Y = y.split("\n"); const i = X.findIndex((l, k) => l !== Y[k]); return i < 0 ? "" : ` — línea ${i}: «${X[i]}» frente a «${Y[i]}»`; };
  ok(svc === generarSvc(esperado, c.desfase), `.svc idéntico al de la capa de datos (${svc.split("\n")[0]} filas)${difiere(svc, generarSvc(esperado, c.desfase))}`);
  const sinPosicion = c.trazos.reduce((n, tr) => n + tr.errores.length, 0);
  ok(csv === generarCsv(esperado, c.desfase) && csv.split("\n").filter((l) => /^\d+,[^,]*,,,/.test(l)).length === sinPosicion, `.csv idéntico, con ${sinPosicion} filas sin posición`);
  const j2 = JSON.parse(generarJson(esperado, c.desfase, json.fichero));
  ok(JSON.stringify({ ...json, guardado: 0 }) === JSON.stringify({ ...j2, guardado: 0 }), `.json idéntico (${json.puntos} puntos, ${json.trazos} trazos, ${json.paginas.length} páginas)`);
  ok(boli.borrados === 1 && boli.memoria.length === 0, "memoria borrada del bolígrafo una sola vez");
  ok(puntos() === "1952 puntos", "la pantalla sigue igual tras guardar");
  $("descartar").click();
  ok(puntos() === "" && $("guardar").disabled && $("paginas").hidden && dialogos.length === 1, "«Nueva grabación» limpia sin preguntar tras bajar el _puntos.csv");

  // 4. Desconexión.
  boli.desconectar();
  ok(estado() === "Sin conectar" && /Se ha perdido la conexión/.test(aviso()) && !$("conectar").hidden, `desconexión: ${aviso()}`);

  // 5. Volver a conectar con algo ya guardado en la memoria (el borrado no llegó): no se repite y se borra.
  boli.memoria = MEM;
  ok(await conectar(), "reconecta sin recargar");
  ok(await hasta(() => /ya estaba guardada/.test(aviso())), `memoria ya guardada: ${aviso()}`);
  ok(puntos() === "" && boli.borrados === 2, "no se repite en pantalla y se borra del bolígrafo");

  // 6. Se corta a mitad de tarea: lo escrito conectado sigue en pantalla y lo de la memoria se añade al reconectar.
  escribir();
  boli.desconectar();
  boli.memoria = MEM2;
  ok(await conectar(), "reconecta");
  ok(await hasta(() => puntos() === "1949 puntos"), `lo de antes y lo de la memoria juntos: ${puntos()}`);
  // «Nueva grabación» sin haber guardado: pregunta, quita la pantalla y no toca la memoria del bolígrafo.
  $("descartar").click();
  ok(puntos() === "" && boli.borrados === 2 && boli.memoria.length === 1 && dialogos.length === 2, "«Nueva grabación» pregunta y limpia sin borrar la memoria");

  // 6b. «Nueva grabación» con el bolígrafo apoyado: el resto del trazo sigue en la grabación nueva.
  const enviar = (ls) => { for (const l of ls) { const { t, hex } = JSON.parse(l); globalThis.neoPaquete(Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16)), t); } };
  const mitad = Math.floor(lineas.length / 2);
  enviar(lineas.slice(0, mitad));
  const antes = Number(puntos().replace(/\D/g, ""));
  $("descartar").click(); enviar(lineas.slice(mitad));
  ok(antes > 0 && Number(puntos().replace(/\D/g, "")) === 1947 - antes, `el trazo sigue: ${puntos()} (antes ${antes})`);
  $("descartar").click();

  // 7. Desconexión durante la descarga de la memoria: no se queda colgada.
  boli.desconectar();
  boli.cuelgaDescarga = true;
  ok(await conectar(), "reconecta");
  ok(await hasta(() => estado() === "Leyendo la memoria del bolígrafo…"), "descargando la memoria");
  boli.desconectar();
  ok(estado() === "Sin conectar" && /Se ha perdido la conexión/.test(aviso()), `desconexión en la descarga: ${estado()}`);
  boli.cuelgaDescarga = false;

  // 8. La conexión no responde: a los 15 s se corta y se puede volver a intentar sin recargar.
  boli.responde = false;
  const d0 = boli.desconexiones;
  $("conectar").click();
  ok(await hasta(() => estado() === "Conectando…", 3000), "conectando…");
  ok(await hasta(() => /No se ha podido conectar/.test(aviso()), 17000), `a los 15 s: ${aviso()}`);
  ok(estado() === "Sin conectar" && boli.desconexiones >= d0 + 2, "cortado (antes de intentar y al agotar el tiempo)");
  boli.responde = true;
  ok(await conectar(), "segundo intento conecta sin recargar");
  ok(await hasta(() => puntos() === "2 puntos"), `y descarga la memoria pendiente: ${puntos()}`);
  return res;
}
