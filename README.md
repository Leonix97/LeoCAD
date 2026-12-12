# LeoCat

Visor y editor básico de planos **DWG** y **DXF** para el celular. Es una app web instalable (PWA): se instala desde Chrome en Android, aparece con su ícono como cualquier app y funciona sin internet. Los archivos se procesan en el mismo teléfono; nada se sube a ningún servidor.

## Publicarla en GitHub Pages

1. Crea un repositorio nuevo (por ejemplo `LeoCat`).
2. Sube **todo lo que está dentro de la carpeta `LeoCat` del ZIP** a la raíz del repositorio: `index.html`, `app.js`, `worker.js`, `sw.js`, `manifest.webmanifest` y las carpetas `chunks/`, `wasm/` e `icons/`.
3. En el repositorio, ve a **Settings → Pages**. Elige *Deploy from a branch*, la rama `main` y la carpeta `/ (root)`, y guarda.
4. Al minuto queda en `https://TU-USUARIO.github.io/LeoCat/`.

## Instalarla en Android

1. Abre ese enlace en **Chrome**.
2. Toca el menú **⋮ → Instalar app** (o *Agregar a pantalla principal*). También aparece el botón **Instalar app** en la pantalla de inicio de LeoCat.
3. Ya instalada, aparece en **Compartir** de WhatsApp, Drive o el gestor de archivos: compartes un `.dwg` y se abre directo en LeoCat.

La primera vez descarga el motor DWG (unos 2 MB comprimidos). Después funciona sin conexión.

Si quieres un **APK** de verdad: entra a <https://www.pwabuilder.com>, pega el enlace de GitHub Pages y descarga el paquete Android. La app es la misma.

## Qué hace

- **Abre** DWG de AutoCAD R13 a 2018+ y DXF (cualquier versión). Muestra capas, colores, tipos de línea, bloques con atributos, cotas, sombreados, textos y tablas. También funciona bien con coordenadas UTM grandes.
- **Navegación:** con un dedo mueves la vista, con dos haces zoom, y un botón ajusta el dibujo a la pantalla.
- **Selección:** se toca un objeto o se usa una ventana, que funciona como en AutoCAD: de izquierda a derecha toma lo que queda dentro y de derecha a izquierda lo que cruza. Se pueden estirar los pinzamientos.
- **Dibujo:** línea, polilínea, rectángulo, círculo y texto.
- **Edición:** mover, copiar, rotar, escalar y borrar. En Propiedades cambias la capa, el color, las coordenadas, la longitud, el radio, el texto y los atributos.
- **Medición:** distancia y ángulo, y también área y perímetro.
- **Capas:** mostrar u ocultar, bloquear, cambiar el color, crear una capa nueva y fijar la capa actual.
- **Precisión:** referencia a objetos (extremo, punto medio, centro, intersección) y modo ortogonal. Los valores se escriben así: `5`, `10,20`, `@3,4`, `8<45`.
- **Deshacer y rehacer**, y **autoguardado**: si cierras la app, al volver puedes continuar donde quedaste.
- **Guardar** en DXF (formato AutoCAD 2007) y **exportar la vista a PNG**.

## Límites

- **Guarda en DXF, no en DWG**, porque no hay un escritor DWG libre y confiable. AutoCAD abre el DXF directamente y desde ahí puedes hacer *Guardar como → DWG*.
- Los objetos 3D (sólidos, regiones), las imágenes, los wipeouts y las tolerancias no se muestran, y se omiten al guardar. La app avisa cuántos hay.
- Al guardar, las cotas se convierten en un bloque que se ve igual pero ya no es una cota asociativa. Las directrices pasan a ser líneas más texto.
- Solo se trabaja en el espacio modelo. Los layouts y las ventanas de presentación no se cargan.
- Los DWG muy antiguos (R12 o anteriores) no se pueden abrir.

## Código fuente

La carpeta `fuente/` tiene el código. Para recompilar: `npm install` y luego `./build.sh`. El resultado queda en `dist/`.

## Licencia

Usa [LibreDWG](https://www.gnu.org/software/libredwg/) mediante `@mlightcad/libredwg-web`, que tiene licencia **GPL-3.0**. Por eso la app también es GPL-3.0. El DXF se escribe con `@tarikjabiri/dxf` (MIT).
