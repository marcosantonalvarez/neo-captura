# Neo Captura

Página web para capturar escritura con el bolígrafo **Neo smartpen M1+** desde Google Chrome (Web Bluetooth).
Conectar, grabar y guardar. Al guardar descarga tres ficheros:

- `.svc`: formato de HandAQUS y SVC ANALYTICS (número de filas y `x y t estado azimut altitud presión`, enteros).
- `.csv`: datos en bruto de cada punto (coordenadas Ncode, presión, horas, inclinación).
- `.json`: metadatos (desfase del reloj del bolígrafo y unidades del `.svc`).

Sin servidor: no envía datos a ningún sitio.

- `public/index.html` y `public/app.js`: toda la aplicación.
- `public/vendor/web_pen_sdk/`: SDK web de NeoLAB, sin modificar; solo se usa para conectar.
- `pruebas/`: `npm test` reproduce las grabaciones reales de `~/Shearn/boli_investigacion/medicion/` (no van en el repositorio).

Despliegue: Render, «Static Site», sin comando de compilación, directorio publicado `public`.
