// Conexión con el Neo smartpen por Web Bluetooth. Igual que herramienta_medicion/app.js, que funciona con
// el bolígrafo real: el SDK web de NeoLAB (sin modificar) solo conecta, autoriza y manda órdenes; los
// datos salen de las notificaciones BLE en bruto, que se capturan antes de que el SDK las toque (el SDK
// pierde el primer punto de cada trazo).
const AJUSTE = { hover: 6, offline: 7, downSampling: 11 };
const FILTROS = [{ services: [0x19f1] }, { services: ["4f99f138-9d53-5bfa-9e50-b147491afe68"] }];
const MSG = { AUTORIZADO: 1, CONTRASENA: 2, DESCONECTADO: 4, NOTAS_MEMORIA: 48, MEMORIA_INICIO: 50,
  MEMORIA_ESTADO: 51, MEMORIA_OK: 52, MEMORIA_FALLO: 53, MEMORIA_BORRADA: 165 };
const URL_SDK = new URL("../vendor/web_pen_sdk/web_pen_sdk.js", import.meta.url).href;
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

// Qué falta si el navegador no puede conectar.
export function soporteBluetooth() {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (navigator.bluetooth) return { ok: true };
  let motivo = "otro";
  if (ios) motivo = "ios";
  else if (/Firefox\//.test(ua)) motivo = "firefox";
  else if (/Safari\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua)) motivo = "safari";
  else if (!window.isSecureContext) motivo = "http";
  return { ok: false, motivo };
}

// Escucha cruda: envuelve addEventListener de las características BLE ANTES de que el SDK se suscriba.
// Si el SDK vuelve a suscribirse a la misma característica (reconexión), quita la escucha anterior.
let receptor = null;
function instalarEscucha() {
  const P = globalThis.BluetoothRemoteGATTCharacteristic?.prototype;
  if (!P || P.__neoCaptura) return;
  P.__neoCaptura = true;
  const add = P.addEventListener, remove = P.removeEventListener;
  const previa = new WeakMap();
  P.addEventListener = function (type, fn, opts) {
    if (type !== "characteristicvaluechanged") return add.call(this, type, fn, opts);
    const ch = this;
    const vieja = previa.get(ch);
    if (vieja) remove.call(ch, type, vieja);
    const envuelta = function (ev) {
      try {
        const dv = ev.target.value;
        receptor?.(new Uint8Array(dv.buffer.slice(dv.byteOffset, dv.byteOffset + dv.byteLength)), ch.uuid);
      } catch (e) { console.error("escucha cruda", e); }
      return fn.call(this, ev);
    };
    previa.set(ch, envuelta);
    return add.call(ch, type, envuelta, opts);
  };
}

export class Boligrafo {
  constructor(captura, { avisar = () => {}, cambio = () => {} } = {}) {
    this.captura = captura;
    this.avisar = avisar;
    this.cambio = cambio;
    this.sdk = null;
    this._sdk = null;
    this.device = null;
    this.controller = null;
    this.estado = "desconectado"; // desconectado | conectando | conectado
    this.hover = false;           // ajuste deseado
    this.esperasMsg = [];
    this.registro = [];           // ajustes enviados y su confirmación
    this.notasMemoria = null;
    this.ocupado = false;
    this.temporizador = null;
    this.intencionada = false;
    this.contrasenaProbada = false;
    receptor = (bytes, uuid) => this.captura.paquete(bytes, Date.now(), uuid);
  }

  get conectado() { return this.estado === "conectado"; }

  precargar() {
    if (!this._sdk) {
      this._sdk = (async () => {
        instalarEscucha();
        const sdk = await import(URL_SDK);
        sdk.PenHelper.debugMode?.(false);
        sdk.PenHelper.messageCallback = (_mac, tipo, args) => this._mensaje(tipo, args);
        sdk.PenHelper.dotCallback = () => {};
        this.sdk = sdk;
        return sdk;
      })();
      this._sdk.catch(() => { this._sdk = null; });
    }
    return this._sdk;
  }

  _esperarMsg(pred, ms) {
    return new Promise((resolve) => {
      const w = { pred, resolve };
      this.esperasMsg.push(w);
      setTimeout(() => { this.esperasMsg = this.esperasMsg.filter((x) => x !== w); resolve(null); }, ms);
    });
  }
  _esperarEv(pred, ms) {
    return new Promise((resolve) => {
      let quitar = null;
      const t = setTimeout(() => { quitar?.(); resolve(null); }, ms);
      quitar = this.captura.on((ev) => { if (pred(ev)) { clearTimeout(t); quitar(); resolve(ev); } });
    });
  }

  _mensaje(tipo, args) {
    for (const w of [...this.esperasMsg]) {
      if (w.pred(tipo, args)) { this.esperasMsg = this.esperasMsg.filter((x) => x !== w); w.resolve({ tipo, args }); }
    }
    if (tipo === MSG.CONTRASENA) {
      const c = this.sdk?.PenHelper.pens.find((p) => p.device === this.device) || this.sdk?.PenHelper.pens.at(-1);
      if (!this.contrasenaProbada) {
        // Como la herramienta: 0000, una sola vez (el bolígrafo se borra tras varios intentos fallidos).
        this.contrasenaProbada = true;
        c?.InputPassword?.("0000");
      } else {
        this.avisar("El bolígrafo tiene una contraseña distinta de 0000. Quítala con la aplicación Neo Studio y vuelve a conectar.", true);
        this.desconectar();
      }
    } else if (tipo === MSG.DESCONECTADO) {
      this._desconectado("sdk");
    } else if (tipo === MSG.MEMORIA_OK && this.captura.memoria && Array.isArray(args)) {
      this.captura.memoria.sdkTrazos.push(...args);
    } else if (tipo === MSG.MEMORIA_ESTADO && this.alProgresoMemoria) {
      this.alProgresoMemoria(args);
    }
  }

  async conectar() {
    if (this.estado !== "desconectado") return false;
    if (!navigator.bluetooth) throw new Error("Este navegador no tiene Web Bluetooth: abre la aplicación en Google Chrome en un ordenador.");
    let disponible = true;
    try { disponible = await navigator.bluetooth.getAvailability(); } catch { /* algunos Chrome no lo implementan */ }
    if (!disponible) throw new Error("El Bluetooth del ordenador está apagado o no hay adaptador. Actívalo y vuelve a pulsar «Conectar bolígrafo».");
    const sdkP = this.precargar();
    let device;
    try {
      // El M1+ cambia de dirección Bluetooth al reconectar: siempre con el selector de Chrome.
      device = await navigator.bluetooth.requestDevice({ filters: FILTROS });
    } catch (e) {
      if (e?.name === "NotFoundError") return false; // selector cancelado
      throw e;
    }
    this.estado = "conectando";
    this.cambio();
    try {
      const sdk = await sdkP;
      this.device = device;
      this.intencionada = false;
      this.contrasenaProbada = false;
      if (!device.__neoCaptura) {
        device.__neoCaptura = true;
        device.addEventListener("gattserverdisconnected", () => { if (this.device === device) this._desconectado("gatt"); });
      }
      this.captura.nuevaConexion("bluetooth");
      const autorizado = this._esperarMsg((tipo) => tipo === MSG.AUTORIZADO, 30000);
      sdk.PenHelper.connectDevice(device);
      if (!(await autorizado)) throw new Error("El bolígrafo no respondió en 30 s. Ponle la tapa, vuelve a quitársela y pulsa otra vez «Conectar bolígrafo».");
      await this._preparar();
      return true;
    } catch (e) {
      this.estado = "desconectado";
      try { device.gatt?.disconnect(); } catch { /* nada */ }
      this.cambio();
      throw e;
    }
  }

  // Al conectar: estado, down sampling desactivado, memoria sin conexión revisada y desactivada, hover
  // según el ajuste. La hora del bolígrafo no se toca: se mide su desfase (cada estado, bajada y subida).
  async _preparar() {
    const pens = this.sdk.PenHelper.pens;
    this.controller = pens.find((p) => p.device === this.device) || pens.at(-1);
    const con = this.captura.con;
    const st = await this.pedirEstado();
    con.ajustesOriginales = st ? { down_sampling: !!st.downSampling, guardado_sin_conexion: !!st.offlineSave, hover: !!st.hover } : null;
    if (st?.downSampling) await this.cambiarAjuste("downSampling", false);
    this.notasMemoria = await this.listaMemoria();
    if (st?.offlineSave) await this.cambiarAjuste("offline", false);
    if (st && !!st.hover !== !!this.hover) await this.cambiarAjuste("hover", !!this.hover);
    const fin = await this.pedirEstado();
    con.ajustesFinales = fin ? { down_sampling: !!fin.downSampling, guardado_sin_conexion: !!fin.offlineSave, hover: !!fin.hover } : null;
    if (this.estado !== "conectando" || !this.device?.gatt?.connected) throw new Error("Se ha perdido la conexión mientras se preparaba el bolígrafo. Pulsa otra vez «Conectar bolígrafo».");
    this.estado = "conectado";
    clearInterval(this.temporizador);
    // Un estado cada minuto: batería y más muestras para el desfase del reloj.
    this.temporizador = setInterval(() => {
      if (this.conectado && !this.ocupado && !this.captura.trazo) { try { this.controller.RequestPenStatus(); } catch { /* nada */ } }
    }, 60000);
    this.cambio();
  }

  async pedirEstado() {
    if (!this.controller) return null;
    const w = this._esperarEv((ev) => ev.kind === "status", 3000);
    try { this.controller.RequestPenStatus(); } catch { return null; }
    return w;
  }

  async cambiarAjuste(nombre, valor) {
    const c = this.controller;
    if (!c) return false;
    const tipo = AJUSTE[nombre];
    const w = this._esperarEv((ev) => ev.kind === "setting_change" && ev.settingType === tipo, 3000);
    try {
      if (nombre === "hover") c.SetHoverEnable(valor);
      else if (nombre === "offline") c.SetOfflineDataEnable(valor);
      else if (nombre === "downSampling") c.mClientV2.ReqSetupDownSampling(valor);
    } catch (e) {
      this.registro.push({ t: Date.now(), ajuste: nombre, valor, error: String(e?.message || e) });
      return false;
    }
    const r = await w;
    const st = await this.pedirEstado();
    const campo = { hover: "hover", offline: "offlineSave", downSampling: "downSampling" }[nombre];
    const confirmado = st ? !!st[campo] === !!valor : null;
    this.registro.push({ t: Date.now(), ajuste: nombre, valor, respuesta_ok: r ? r.ok : null, confirmado_en_estado: confirmado });
    if (confirmado === false) {
      const nombres = { hover: "puntos en el aire", offline: "guardado sin conexión", downSampling: "down sampling" };
      this.avisar(`El bolígrafo no aceptó el ajuste «${nombres[nombre]}». Se puede seguir; queda anotado en los metadatos.`, true);
    }
    return !!confirmado;
  }

  async listaMemoria() {
    if (!this.controller) return null;
    const w = this._esperarMsg((tipo) => tipo === MSG.NOTAS_MEMORIA, 6000);
    try { this.controller.RequestOfflineNoteList(0, 0); } catch { return null; }
    const r = await w;
    return r ? (Array.isArray(r.args) ? r.args : []) : null;
  }

  // Descarga lo guardado sin conexión (como --recuperar de la herramienta), sin borrarlo todavía: se borra
  // aparte, cuando ya está guardado en el ordenador.
  async descargarMemoria(participante, alProgreso = () => {}) {
    if (!this.conectado) throw new Error("Conecta el bolígrafo primero.");
    this.ocupado = true;
    try {
      const notas = await this.listaMemoria();
      if (notas === null) throw new Error("El bolígrafo no respondió a la petición de la memoria. Vuelve a intentarlo.");
      if (!notas.length) return { vacia: true, notas: [] };
      this.captura.empezarMemoria(participante);
      const resultados = [];
      for (let i = 0; i < notas.length; i++) {
        const n = notas[i];
        this.alProgresoMemoria = (pct) => alProgreso((i + Math.min(100, Number(pct) || 0) / 100) / notas.length);
        const fin = this._esperarMsg((tipo, a) => (tipo === MSG.MEMORIA_ESTADO && a >= 100) || tipo === MSG.MEMORIA_FALLO, 120000);
        this.controller.RequestOfflineData(n.Section, n.Owner, n.Note, false, []);
        const r = await fin;
        resultados.push({ libreta: `${n.Section}.${n.Owner}.${n.Note}`, resultado: r ? (r.tipo === MSG.MEMORIA_FALLO ? "fallo o vacía" : "completa") : "sin respuesta" });
        await pausa(1500); // el último bloque se descomprime de forma asíncrona
      }
      this.alProgresoMemoria = null;
      const tarea = await this.captura.terminarMemoria();
      tarea.memoria.libretas = resultados;
      return { vacia: false, notas, tarea };
    } catch (e) {
      if (this.captura.memoria) await this.captura.terminarMemoria();
      throw e;
    } finally {
      this.ocupado = false;
      this.alProgresoMemoria = null;
    }
  }

  async borrarMemoria(notas) {
    const grupos = new Map();
    for (const n of notas) {
      const k = `${n.Section}.${n.Owner}`;
      if (!grupos.has(k)) grupos.set(k, { s: n.Section, o: n.Owner, notas: [] });
      grupos.get(k).notas.push(n.Note);
    }
    let ok = true;
    for (const g of grupos.values()) {
      const w = this._esperarMsg((tipo) => tipo === MSG.MEMORIA_BORRADA, 8000);
      this.controller.RequestOfflineDelete(g.s, g.o, g.notas);
      const r = await w;
      if (!r || r.args?.Result === false) ok = false;
    }
    this.notasMemoria = await this.listaMemoria();
    return ok;
  }

  desconectar() {
    this.intencionada = true;
    try { this.sdk?.PenHelper.disconnect(this.controller); } catch { /* nada */ }
    try { this.device?.gatt?.disconnect(); } catch { /* nada */ }
  }

  _desconectado(origen) {
    if (this.estado === "desconectado") return;
    const estaba = this.estado;
    this.estado = "desconectado";
    clearInterval(this.temporizador);
    this.captura.finConexion();
    this.cambio();
    if (this.intencionada) this.avisar("Bolígrafo desconectado.");
    else if (estaba === "conectado") {
      this.avisar("Se ha perdido la conexión con el bolígrafo. Pulsa «Conectar bolígrafo» y vuelve a elegirlo en la lista: el M1+ cambia de dirección Bluetooth al reconectar. Si había una tarea en curso, sigue abierta y lo que se escriba al reconectar se añade a ella.", true);
    }
    this.ultimaDesconexion = { origen, t: Date.now() };
  }
}
