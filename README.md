# Neo Captura

Página web para capturar escritura con el bolígrafo **Neo smartpen M1+** desde Google Chrome (Web Bluetooth).
Conectar, grabar y guardar. «Guardar» descarga un fichero en el formato elegido, en la carpeta de descargas de Chrome
y sin pedir permisos; la pantalla no se borra, así que se pueden bajar varios formatos de la misma grabación con el
mismo nombre. «Nueva grabación» la vacía (avisa si falta el `_puntos.csv` o el `_balanza.csv`). La memoria del bolígrafo
se borra al guardar el `_puntos.csv`. Los ficheros se llaman `neo_<fecha-hora>` más el sufijo del formato.

- `_puntos.csv` (por defecto): datos en bruto de cada punto (coordenadas Ncode, presión, horas, inclinación). Las tramas en las
  que la cámara no leyó el patrón van como filas con presión y sin posición ni inclinación.
- `_puntos.svc`: formato de HandAQUS y SVC ANALYTICS (número de filas y `x y t estado azimut altitud presión`, enteros).
- `_metadatos.json`: metadatos (desfase del reloj del bolígrafo y unidades del `.svc`).
- `_balanza.csv` (si se conectó una balanza con «Conectar balanza», Web Serial): `t_ordenador_ms,gramos,linea`.

Una tabla muestra en vivo la media, el mínimo y el máximo de la presión, la inclinación X/Y y el giro en el intervalo
elegido (1 a 10 s), los puntos por segundo y la última lectura de la balanza; se actualiza 2 veces por segundo.

Sin servidor: no envía datos a ningún sitio.

- `public/index.html` y `public/app.js`: toda la aplicación.
- `public/vendor/web_pen_sdk/`: SDK web de NeoLAB, sin modificar; solo se usa para conectar.
- `pruebas/`: `npm test` reproduce las grabaciones reales de `~/Shearn/boli_investigacion/medicion/` (no van en el repositorio).

Despliegue: Render, «Static Site», sin comando de compilación, directorio publicado `public`.
