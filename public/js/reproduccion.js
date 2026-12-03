// Modo de prueba: reproduce un paquetes_crudos.ndjson (una notificación BLE por línea: {t, hex, …}) como
// si llegara del bolígrafo, con su hora de llegada original. El reloj de la aplicación pasa a ser virtual.
import { hexToBytes } from "./protocolo.js";

export function leerGrabacion(texto) {
  const paquetes = [];
  let malas = 0;
  for (const linea of String(texto).split(/\r?\n/)) {
    if (!linea.trim()) continue;
    try {
      const o = JSON.parse(linea);
      if (typeof o.hex === "string" && o.hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(o.hex) && Number.isFinite(o.t)) {
        paquetes.push({ t: o.t, hex: o.hex, uuid: typeof o.uuid === "string" ? o.uuid : "" });
      } else malas++;
    } catch { malas++; }
  }
  return { paquetes, malas };
}

export class Reproductor {
  constructor(captura, { alCambio = () => {} } = {}) {
    this.captura = captura;
    this.alCambio = alCambio;
    this.paquetes = [];
    this.nombre = null;
    this.estado = "vacio"; // vacio | listo | reproduciendo | terminado | parado
    this.i = 0;
    this.velocidad = 1;
    this.timer = null;
    this.pausaMax = 2000; // las pausas de más de 2 s se acortan a 2 s
  }

  cargar(paquetes, nombre) {
    this.parar();
    this.paquetes = paquetes;
    this.nombre = nombre;
    this.i = 0;
    this.estado = paquetes.length ? "listo" : "vacio";
    this.alCambio();
  }

  get activo() { return this.estado === "reproduciendo"; }
  get duracion() { return this.paquetes.length ? this.paquetes.at(-1).t - this.paquetes[0].t : 0; }
  get progreso() { return this.paquetes.length ? this.i / this.paquetes.length : 0; }

  // Hora virtual (ms Unix de la grabación).
  ahora() {
    if (this.estado === "reproduciendo") return this.base + (performance.now() - this.r0) * this.velocidad;
    if (this.finVirtual != null) return this.finVirtual + (performance.now() - this.rFin);
    return Date.now();
  }

  empezar(velocidad = 1) {
    if (!this.paquetes.length || this.activo) return;
    this.velocidad = velocidad;
    this.i = 0;
    this.base = this.paquetes[0].t;
    this.r0 = performance.now();
    this.estado = "reproduciendo";
    this.captura.nuevaConexion("reproduccion");
    this.timer = setInterval(() => this.paso(), 15);
    this.alCambio();
  }

  paso() {
    if (!this.activo) return;
    let tv = this.ahora();
    const n = this.paquetes.length;
    if (this.i < n && this.paquetes[this.i].t - tv > this.pausaMax) {
      const salto = this.paquetes[this.i].t - this.pausaMax - tv;
      this.base += salto;
      tv += salto;
    }
    let k = 0;
    while (this.i < n && this.paquetes[this.i].t <= tv && k < 5000) {
      const p = this.paquetes[this.i++];
      this.captura.paquete(hexToBytes(p.hex), p.t, p.uuid);
      k++;
    }
    if (this.i >= n) this._fin("terminado");
  }

  parar() { if (this.activo) this._fin("parado"); }

  _fin(estado) {
    this.finVirtual = this.ahora();
    this.rFin = performance.now();
    clearInterval(this.timer);
    this.timer = null;
    this.estado = estado;
    this.captura.finConexion();
    this.alCambio();
  }
}
