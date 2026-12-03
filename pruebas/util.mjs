// Utilidades de las pruebas en Node.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hexToBytes } from "../public/js/protocolo.js";
import { Captura } from "../public/js/modelo.js";

export const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MEDICION = "/home/marcos/Shearn/boli_investigacion/medicion";
export const GRABACIONES = {
  "2026-12-02": path.join(MEDICION, "2026-12-02_130549"),
  "2026-12-03": path.join(MEDICION, "2026-12-03_133656"),
};
export const HERRAMIENTA = "/home/marcos/Shearn/boli_investigacion/herramienta_medicion";

export function leerNdjson(fichero) {
  return fs.readFileSync(fichero, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

export function leerCsv(fichero) {
  const [cab, ...filas] = fs.readFileSync(fichero, "utf8").trim().split("\n");
  const cols = cab.split(",");
  return filas.map((l) => {
    // los CSV de la herramienta solo entrecomillan el campo info, que va al final
    const partes = [], re = /("([^"]|"")*"|[^,]*)(,|$)/g;
    let m;
    while ((m = re.exec(l)) && partes.length < cols.length) { partes.push(m[1]); if (m[3] === "") break; }
    return Object.fromEntries(cols.map((c, i) => [c, partes[i] ?? ""]));
  });
}

// Alimenta el modelo con una grabación. Si `porTareas`, abre y cierra tareas según la etiqueta `tarea`
// que la herramienta guardó en cada paquete; si no, mete todo en una sola tarea «libre».
export function reproducir(paquetes, { porTareas = false, participante = "P01" } = {}) {
  let ahora = paquetes[0]?.t ?? 0;
  const cap = new Captura({ ahora: () => ahora });
  cap.nuevaConexion("prueba");
  const tareas = [];
  if (!porTareas) cap.empezarTarea({ id: "libre", nombre: "Libre" }, participante);
  let actual = null;
  for (const p of paquetes) {
    ahora = p.t;
    if (porTareas && (p.tarea ?? null) !== actual) {
      if (cap.tarea) tareas.push(cap.terminarTarea());
      actual = p.tarea ?? null;
      if (actual) cap.empezarTarea({ id: actual, nombre: actual }, participante);
    }
    cap.paquete(hexToBytes(p.hex), p.t, p.uuid);
  }
  if (cap.tarea) tareas.push(cap.terminarTarea());
  return { cap, tareas };
}

// ───── Tramas sintéticas (para pruebas sin grabación) ─────
export function trama(cmd, datos, { resultado = null } = {}) {
  const cuerpo = [cmd];
  if (resultado != null) cuerpo.push(resultado);
  cuerpo.push(datos.length & 0xff, (datos.length >> 8) & 0xff, ...datos);
  const out = [0xc0];
  for (const b of cuerpo) {
    if (b === 0xc0 || b === 0xc1 || b === 0x7d) out.push(0x7d, b ^ 0x20); else out.push(b);
  }
  out.push(0xc1);
  return Uint8Array.from(out);
}
const le = (v, n) => { const o = []; let x = BigInt(v); for (let i = 0; i < n; i++) { o.push(Number(x & 0xffn)); x >>= 8n; } return o; };
export const T = {
  version: (mac = [1, 2, 3, 4, 5, 6]) => {
    const d = new Array(70).fill(0);
    const put = (s, i) => [...s].forEach((c, k) => { d[i + k] = c.charCodeAt(0); });
    put("NWP-F55", 0); put("1.02", 16); put("2.23", 32); put("Neosmartpen_M1+", 40);
    mac.forEach((b, k) => { d[58 + k] = b; });
    return trama(0x81, d, { resultado: 0 });
  },
  estado: (penTime, { offline = 0, hover = 0, ds = 0, bat = 80 } = {}) => {
    const d = new Array(44).fill(0);
    le(penTime, 8).forEach((b, k) => { d[3 + k] = b; });
    le(852, 2).forEach((b, k) => { d[13 + k] = b; });
    d[19] = hover; d[20] = bat; d[21] = offline; d[24] = ds;
    return trama(0x84, d, { resultado: 0 });
  },
  bajada: (ec, penTime) => trama(0x69, [ec, ...le(penTime, 8), 0, ...le(0xffffff, 4)]),
  pagina: (ec, s, o, n, p) => trama(0x6b, [ec, o & 0xff, (o >> 8) & 0xff, (o >> 16) & 0xff, s, ...le(n, 4), ...le(p, 4)]),
  punto: (ec, dt, f, x, y) => trama(0x6c, [ec, dt, ...le(f, 2), ...le(Math.floor(x), 2), ...le(Math.floor(y), 2),
    Math.round((x % 1) * 100), Math.round((y % 1) * 100), 90, 120, ...le(7, 2)]),
  subida: (ec, penTime, n) => trama(0x6a, [ec, ...le(penTime, 8), ...le(n, 2), ...le(n + 1, 2), ...le(n + 1, 2), ...le(n, 2), ...le(n, 2)]),
  aire: (dt, x, y) => trama(0x6f, [dt, ...le(Math.floor(x), 2), ...le(Math.floor(y), 2), Math.round((x % 1) * 100), Math.round((y % 1) * 100)]),
};
export { le };
