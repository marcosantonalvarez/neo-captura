// Lienzo con los trazos de la página Ncode actual. Se redibuja entero cuando cambia algo (como mucho
// una vez por fotograma). Los trazos de la tarea resaltada van en negro y el resto en gris.
const NIVELES = 8;

export class Lienzo {
  constructor(canvas, captura, pie) {
    this.canvas = canvas;
    this.captura = captura;
    this.pie = pie;
    this.resaltar = null;
    this.visto = -1;
    this.tam = "";
    const bucle = () => { this._quizaDibujar(); requestAnimationFrame(bucle); };
    requestAnimationFrame(bucle);
  }

  marcar() { this.visto = -1; }

  _quizaDibujar() {
    const c = this.canvas, dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    const tam = `${w}x${h}`;
    if (this.visto === this.captura.version && this.tam === tam) return;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    this.tam = tam;
    this.visto = this.captura.version;
    this.dibujar(dpr);
  }

  dibujar(dpr = window.devicePixelRatio || 1) {
    const c = this.canvas, ctx = c.getContext("2d");
    const W = c.width, H = c.height;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);
    const clave = this.captura.pagina;
    const lista = (clave && this.captura.dibujo.get(clave)) || [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0;
    for (const d of lista) for (const [x, y] of d.pts) {
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; n++;
    }
    if (this.pie) {
      this.pie.textContent = clave ? `Página Ncode ${clave} · ${lista.length} ${lista.length === 1 ? "trazo" : "trazos"} en esta sesión` : "";
    }
    if (!n) {
      ctx.fillStyle = "#8a8a8a";
      ctx.font = `${15 * dpr}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText("Aquí aparece lo que se escribe en la página actual", W / 2, H / 2);
      return;
    }
    // Encuadre: lo escrito en la página, con un mínimo de 30 unidades Ncode (~7 cm) y un margen.
    const MIN = 30, m = 0.06;
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const bw = Math.max(MIN, maxX - minX), bh = Math.max(MIN, maxY - minY);
    const esc = Math.min((W * (1 - 2 * m)) / bw, (H * (1 - 2 * m)) / bh);
    const ox = W / 2 - cx * esc, oy = H / 2 - cy * esc;
    const maxP = this.captura.boli.maxPresion || 852;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const d of lista) {
      const activo = this.resaltar && d.tarea === this.resaltar;
      ctx.strokeStyle = activo ? "#141414" : "#b8b8b8";
      const pts = d.pts;
      if (pts.length === 1) {
        ctx.fillStyle = ctx.strokeStyle;
        ctx.beginPath(); ctx.arc(pts[0][0] * esc + ox, pts[0][1] * esc + oy, 1.5 * dpr, 0, 7); ctx.fill();
        continue;
      }
      // Grosor según la presión, agrupado en niveles para no trazar cada segmento por separado.
      const caminos = Array.from({ length: NIVELES }, () => []);
      for (let i = 1; i < pts.length; i++) {
        const f = Math.min(1, Math.max(0, (pts[i][2] || 0) / maxP));
        caminos[Math.min(NIVELES - 1, Math.floor(f * NIVELES))].push(i);
      }
      caminos.forEach((idx, nivel) => {
        if (!idx.length) return;
        ctx.lineWidth = (0.7 + (2.6 * (nivel + 0.5)) / NIVELES) * dpr;
        ctx.beginPath();
        for (const i of idx) {
          ctx.moveTo(pts[i - 1][0] * esc + ox, pts[i - 1][1] * esc + oy);
          ctx.lineTo(pts[i][0] * esc + ox, pts[i][1] * esc + oy);
        }
        ctx.stroke();
      });
    }
  }
}
