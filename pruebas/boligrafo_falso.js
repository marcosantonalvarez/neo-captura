// Bolígrafo falso para Chrome headless: sustituye navigator.bluetooth por un dispositivo GATT que contesta
// como el M1+ con las tramas grabadas por la herramienta de medición (versión, estado, ajustes, lista y
// bloques de la memoria, borrado). Así el SDK web real hace su conexión, autorización y órdenes contra
// la aplicación. Se inyecta antes de cargar la página; navegador.mjs rellena los datos.
(() => {
  const DATOS = __DATOS__;
  const NOTI = "00002ba1-0000-1000-8000-00805f9b34fb", ESCR = "00002ba0-0000-1000-8000-00805f9b34fb";
  const hexABytes = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
  const le = (v, n) => { const o = []; let x = BigInt(v); for (let i = 0; i < n; i++) { o.push(Number(x & 0xffn)); x >>= 8n; } return o; };
  const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

  function escapar(cuerpo) {
    const out = [0xc0];
    for (const b of cuerpo) { if (b === 0xc0 || b === 0xc1 || b === 0x7d) out.push(0x7d, b ^ 0x20); else out.push(b); }
    out.push(0xc1);
    return out;
  }
  function trama(cmd, datos, resultado = null) {
    return escapar([cmd, ...(resultado == null ? [] : [resultado]), datos.length & 0xff, (datos.length >> 8) & 0xff, ...datos]);
  }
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

  class BluetoothRemoteGATTCharacteristic extends EventTarget {
    constructor(uuid) { super(); this.uuid = uuid; this.value = null; }
    async startNotifications() { return this; }
    async writeValue(data) {
      const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      setTimeout(() => boli.recibir(Uint8Array.from(u8)), 3);
    }
  }
  window.BluetoothRemoteGATTCharacteristic = BluetoothRemoteGATTCharacteristic;

  const boli = {
    st: { hover: 0, offline: 1, ds: 1, bateria: 77 },
    adelanto: 5000,              // el reloj del bolígrafo va 5 s adelantado
    notas: [{ s: 3, o: 27, n: 551 }],
    ec: 0, gatt: null, noti: null, ordenes: [], conexiones: 0, envios: [],
    ahoraBoli() { return Date.now() + this.adelanto; },
    enviar(bytes) {
      if (!this.gatt?.connected) return;
      for (let i = 0; i < bytes.length; i += 180) {
        const trozo = Uint8Array.from(bytes.slice(i, i + 180));
        this.noti.value = new DataView(trozo.buffer);
        this.noti.dispatchEvent(new Event("characteristicvaluechanged"));
      }
    },
    estado() {
      const d = desescapar(hexABytes(DATOS.estado))[0].slice(4); // cmd, resultado, len (2)
      le(this.ahoraBoli(), 8).forEach((b, k) => { d[3 + k] = b; });
      d[19] = this.st.hover; d[20] = this.st.bateria; d[21] = this.st.offline; d[24] = this.st.ds;
      return trama(0x84, d, 0);
    },
    recibir(u8) {
      for (const t of desescapar(u8)) {
        const cmd = t[0], datos = t.slice(3);
        this.ordenes.push(cmd);
        if (cmd === 0x01) setTimeout(() => this.enviar(hexABytes(DATOS.version)), 15);
        else if (cmd === 0x04) this.enviar(this.estado());
        else if (cmd === 0x11) this.enviar(hexABytes("c0910001002cc1"));
        else if (cmd === 0x05) {
          const [tipo, valor] = datos;
          if (tipo === 6) this.st.hover = valor; else if (tipo === 7) this.st.offline = valor; else if (tipo === 11) this.st.ds = valor;
          this.enviar(trama(0x85, [tipo, 0], 0));
        } else if (cmd === 0x21) {
          const d = [...le(this.notas.length, 2)];
          for (const x of this.notas) d.push(x.o & 0xff, (x.o >> 8) & 0xff, (x.o >> 16) & 0xff, x.s, ...le(x.n, 4));
          this.enviar(trama(0xa1, d, 0));
        } else if (cmd === 0x23) this.enviarMemoria();
        else if (cmd === 0x25) { this.notas = []; this.enviar(trama(0xa5, [], 0)); }
      }
    },
    async enviarMemoria() {
      const M = DATOS.memoria;
      const crudo = [];
      for (const s of M.trazos) {
        crudo.push(...le(s.pagina, 4), ...le(s.bajada, 8), ...le(s.subida, 8), 0, ...le(0xffffff, 4), ...le(s.puntos.length, 2));
        for (const [dt, f, x, y, tx, ty, tw] of s.puntos) {
          crudo.push(dt, ...le(f, 2), ...le(Math.floor(x), 2), ...le(Math.floor(y), 2), Math.round((x - Math.floor(x)) * 100),
            Math.round((y - Math.floor(y)) * 100), tx, ty, ...le(tw, 2), 0, 0, 0);
        }
      }
      const comp = new Uint8Array(await new Response(new Blob([Uint8Array.from(crudo)]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
      this.enviar(trama(0xa3, [...le(M.trazos.length, 4), ...le(crudo.length, 4), 1], 0));
      await pausa(30);
      const cab = [...le(1, 2), 1, ...le(crudo.length, 2), ...le(comp.length, 2), 2, 27, 0, 0, 3, ...le(551, 4), ...le(M.trazos.length, 2)];
      this.enviar(trama(0x24, [...cab, ...comp]));
    },
    // Manda los trazos grabados [desde, hasta), con su ritmo de llegada, la hora del bolígrafo de ahora y
    // el contador de eventos seguido.
    async trazos(desde, hasta) {
      for (const tr of DATOS.trazos.slice(desde, hasta)) {
        const bajada = this.ahoraBoli() - 40;
        const t0 = performance.now();
        this.envios.push({ trazo: tr.n, bajada_boli: bajada, ordenador: Date.now() });
        for (const n of tr.notificaciones) {
          const espera = n.dt - (performance.now() - t0);
          if (espera > 0) await pausa(espera);
          const out = [];
          for (const c of n.tramas) {
            const cuerpo = c.slice();
            if ([0x69, 0x6a, 0x6b, 0x6c, 0x6d].includes(cuerpo[0])) cuerpo[3] = this.ec++ & 0xff;
            if (cuerpo[0] === 0x69) le(bajada, 8).forEach((b, k) => { cuerpo[4 + k] = b; });
            if (cuerpo[0] === 0x6a) le(bajada + tr.duracion, 8).forEach((b, k) => { cuerpo[4 + k] = b; });
            out.push(...escapar(cuerpo));
          }
          this.enviar(out);
        }
        await pausa(300);
      }
    },
    cortar() { this.gatt?.disconnect(); },
  };

  let n = 0;
  class Gatt {
    constructor(dispositivo) { this.device = dispositivo; this.connected = false; }
    async connect() {
      this.connected = true;
      boli.gatt = this; boli.conexiones++;
      boli.noti = new BluetoothRemoteGATTCharacteristic(NOTI);
      this.escritura = new BluetoothRemoteGATTCharacteristic(ESCR);
      return this;
    }
    disconnect() {
      if (!this.connected) return;
      this.connected = false;
      setTimeout(() => this.device.dispatchEvent(new Event("gattserverdisconnected")), 5);
    }
    async getPrimaryService(uuid) {
      if (uuid !== 0x19f1) throw new DOMException("No Services matching UUID found in Device.", "NotFoundError");
      return {
        getCharacteristic: async (c) => {
          if (c === 0x2ba1) return boli.noti;
          if (c === 0x2ba0) return this.escritura;
          throw new DOMException("No Characteristics matching UUID found in Service.", "NotFoundError");
        },
      };
    }
  }
  class Dispositivo extends EventTarget {
    // El M1+ cambia de dirección Bluetooth al reconectar: cada elección es un dispositivo nuevo.
    constructor() { super(); n++; this.id = `falso-${n}`; this.name = "Neosmartpen_M1+"; this.gatt = new Gatt(this); }
  }
  Object.defineProperty(Navigator.prototype, "bluetooth", {
    configurable: true,
    get: () => ({
      getAvailability: async () => true,
      requestDevice: async (opciones) => { boli.filtros = opciones; return new Dispositivo(); },
    }),
  });
  window.__boliFalso = boli;
})();
