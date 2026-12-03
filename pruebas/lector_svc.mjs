// Reimplementación fiel del lector de .svc de SVC ANALYTICS 1.0.0 (Zenodo 10.5281/zenodo.19634033),
// sacada del bytecode (javap -c, sin ejecutar nada) de:
//   Application/FileReadingController.getFileData, Domain/svcData.putLine, checkErrors y checkStatus,
//   Application/MeasuresCalculatingController.calculateTimeValue y calculateAVGspeedValue.
// Sirve para comprobar que el lector aceptaría nuestros ficheros y qué tiempos calcularía.

export class NumberFormatException extends Error {}

const MIN_INT = -2147483648, MAX_INT = 2147483647;
// Integer.parseInt(String): signo opcional + dígitos, sin espacios; fuera de rango → excepción.
export function parseInt32(s) {
  if (typeof s !== "string" || !/^[+-]?[0-9]+$/.test(s)) throw new NumberFormatException(`For input string: "${s}"`);
  const v = Number(s);
  if (v < MIN_INT || v > MAX_INT) throw new NumberFormatException(`For input string: "${s}" (fuera de int)`);
  return v;
}
// Long.parseLong(String)
export function parseLong(s) {
  if (typeof s !== "string" || !/^[+-]?[0-9]+$/.test(s)) throw new NumberFormatException(`For input string: "${s}"`);
  const v = BigInt(s);
  if (v < -(2n ** 63n) || v > 2n ** 63n - 1n) throw new NumberFormatException(`For input string: "${s}" (fuera de long)`);
  return Number(v);
}

// String.split("\\s"): corta en cada carácter de espacio en blanco ([ \t\n\x0B\f\r]) y quita las cadenas
// vacías del final. Si no hay ningún corte devuelve la cadena entera (también la vacía).
export function splitJava(linea) {
  const re = /[ \t\n\x0B\f\r]/;
  if (!re.test(linea)) return [linea];
  const partes = linea.split(re);
  while (partes.length && partes.at(-1) === "") partes.pop();
  return partes;
}

// BufferedReader.readLine: termina en \n, \r o \r\n; al final del fichero devuelve null.
export function lineasJava(texto) {
  const out = [];
  let i = 0;
  while (i < texto.length) {
    let j = i;
    while (j < texto.length && texto[j] !== "\n" && texto[j] !== "\r") j++;
    out.push(texto.slice(i, j));
    if (j < texto.length && texto[j] === "\r" && texto[j + 1] === "\n") j += 2;
    else if (j < texto.length) j += 1;
    i = j;
  }
  return out;
}

function checkStatus(v) {
  if (v === 0 || v === 2 || v === 4 || v === 6) return 0;
  if (v === 1 || v === 3 || v === 5 || v === 7) return 1;
  return v;
}

export class SvcData {
  constructor() { this.totalLines = 0; this.x = []; this.y = []; this.t = []; this.estado = []; this.az = []; this.alt = []; this.p = []; }
  putLine(_i, p) {
    this.totalLines++;
    this.x.push(parseInt32(p[0]));
    this.y.push(parseInt32(p[1]));
    this.t.push(parseLong(p[2]));
    this.estado.push(checkStatus(parseInt32(p[3])));
    this.az.push(parseInt32(p[4]));
    this.alt.push(parseInt32(p[5]));
    this.p.push(parseInt32(p[6]));
  }
}

// FileReadingController.getFileData: la primera línea es el número de filas (parseInt; 0 → "The file is
// empty!"). Cada línea con menos de 7 campos cierra la señal actual y empieza otra.
export function leerSvc(texto) {
  const lineas = lineasJava(texto);
  if (!lineas.length) throw new Error("fichero sin líneas (readLine devuelve null)");
  const n = parseInt32(lineas[0]);
  if (n === 0) throw new Error("The file is empty!");
  const lista = [];
  let data = new SvcData(), i = 1;
  for (const linea of lineas.slice(1)) {
    const partes = splitJava(linea);
    if (partes.length < 7) { lista.push(data); data = new SvcData(); i = 0; } else data.putLine(i, partes);
    i++;
  }
  lista.push(data);
  return { n, lista };
}

// MeasuresCalculatingController.calculateTimeValue(estado): suma (última t − primera t) de cada racha de
// filas seguidas con ese estado. (Una t igual a 0 la trataría como «sin empezar», como el original.)
export function tiempoSvcAnalytics(d, estado) {
  let total = 0, ini = 0, fin = 0;
  for (let i = 0; i < d.totalLines; i++) {
    const s = d.estado[i], t = d.t[i];
    if (s === estado) { if (ini === 0) { ini = t; fin = t; } else fin = t; }
    else if (ini !== 0 && fin !== 0) { total += fin - ini; ini = 0; fin = 0; }
  }
  if (ini !== 0 && fin !== 0) total += fin - ini;
  return total;
}

// calculateAVGspeedValue(estado): media de distancia/Δt entre filas seguidas con ese estado (unidades/ms).
export function velocidadMediaSvcAnalytics(d, estado) {
  let suma = 0, n = 0;
  for (let i = 0; i < d.totalLines - 1; i++) {
    if (d.estado[i] !== estado || d.estado[i + 1] !== estado) continue;
    const dist = Math.sqrt((d.x[i + 1] - d.x[i]) ** 2 + (d.y[i + 1] - d.y[i]) ** 2);
    suma += dist / (d.t[i + 1] - d.t[i]);
    n++;
  }
  return Math.round((suma / n) * 1000) / 1000;
}
