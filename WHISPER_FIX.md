# Transcripción local con Whisper Base

La aplicación usa [Xenova/whisper-base](https://huggingface.co/Xenova/whisper-base) y Transformers.js 4.3.1. El audio, el vocabulario opcional y la transcripción se procesan en el dispositivo.

## Elección del modelo

| Entorno | Pesos de Whisper | Descarga aproximada de pesos |
| --- | --- | ---: |
| WebGPU con `shader-f16` | Encoder fp16 y decoder q4f16 | 110 MB |
| Firefox, CPU o recuperación de un fallo de GPU | WASM q8 | 77 MB |

Los tamaños excluyen el motor ONNX, el tokenizador y los modelos de traducción. La alternativa fp32 para CPU ocupa unos 291 MB. En las tres demos de este repositorio no redujo la tasa de error frente a q8 en la prueba nativa de diciembre de 2026.

- Firefox usa WASM porque en pruebas anteriores el decoder de WebGPU se quedaba bloqueado tras detectar el idioma. En WASM se evita q4 por el error `TransposeDQWeightsForMatMulNBits Missing required scale`.
- Si WebGPU falla, el cliente reemplaza el worker y vuelve a intentarlo en CPU. Si el worker devuelve el audio, se reutiliza el mismo búfer. Si se bloquea y hay que terminarlo, se vuelve a extraer el audio.
- Los workers de voz y traducción usan la misma URL de ONNX Runtime en CPU. Las cabeceras COOP y COEP de `public/_headers` permiten usar varios hilos en navegadores compatibles. Comprueba `crossOriginIsolated` en la página y conserva CORS en los recursos externos.

## Decisiones que afectan a la calidad

El worker de audio lee los paquetes con [AudioSampleSink](https://mediabunny.dev/guide/media-sinks). Conserva el inicio de la pista respecto al vídeo, respeta las pausas y filtra antes de reducir a 16 kHz. El SRT y la forma de onda comparten ese origen temporal. Un vídeo sin audio o una pista en silencio digital no necesitan los pesos de Whisper.

1. El detector de idioma utiliza el primer bloque con audio y compara los idiomas disponibles en el editor. Solo reutiliza la salida del encoder cuando coinciden todas las muestras del espectrograma. Si Whisper vuelve a buscar dentro del bloque, codifica el audio desplazado.
2. Cada ventana cubre hasta 30 segundos, con 5 segundos de contexto a cada lado cuando hay habla continua. Los cortes sin solape requieren silencio digital y conservan al menos medio segundo de margen. El volumen bajo por sí solo nunca elimina voz.
3. En una repetición prolongada, se permite un único reintento sin vocabulario y con el borde del contexto en una zona más tranquila. Se conserva el intervalo de audio que le corresponde al bloque. No se eliminan del texto las repeticiones legítimas.
4. El campo de nombres admite 120 caracteres. Se cierra la lista con un punto si falta la puntuación final y se usan hasta 48 tokens como contexto anterior de Whisper. Se descartan las entradas con tokens de control. En las coincidencias completas se respetan las mayúsculas indicadas en la lista, sin añadir palabras ni mover sus tiempos. El contexto puede influir también en otras palabras.
5. La vista previa muestra resultados provisionales. La unión de las ventanas y la alineación final determinan los tiempos del editor y del SRT.

## Cómo verificar cambios

Desde la raíz, con las dependencias instaladas, Bun y FFmpeg disponibles, ejecuta las pruebas locales y la comparación opcional con pesos reales.

```sh
bun run build
bun check
bun lint --all
bun test
bun scripts/benchmark-whisper.mjs --long
WHISPER_DTYPE=fp32 bun scripts/benchmark-whisper.mjs
```

Las pruebas automáticas usan las implementaciones reales de Transformers.js con sesiones ONNX deterministas y sin descargas. Al actualizar la librería, revisa las firmas de los métodos internos de generación y alineación de `src/scripts/asr/whisper.ts`. Las pruebas comparan los espectrogramas, la selección de cabezas de atención y las marcas de tiempo con la versión instalada.

El benchmark descarga los pesos la primera vez. Para usar una copia local, pasa como argumento el directorio del modelo con sus archivos de configuración, tokenizador y carpeta `onnx/`. El script calcula la mediana de tres ejecuciones en CPU nativa tras el calentamiento. Excluye la descarga y la conversión del archivo. Compara el idioma, las palabras, los tiempos y la tasa de error de palabra (WER) frente a una referencia manual que normaliza números y puntuación.

La opción `--long` añade una ejecución con la demo de la estación espacial repetida hasta unos 77 segundos. La prueba atraviesa cuatro ventanas y contiene nueve saludos. En esta prueba de estrés interesa que desaparezcan las frases inventadas sin perder saludos reales. La WER puede superar el 100 % cuando hay muchas inserciones. Los resultados de estas muestras pequeñas no son una medida general de precisión.

Para validar en navegador, prueba también un cambio de archivo durante la vista previa, un archivo en silencio, la entrada de vocabulario, los dos idiomas de la interfaz y una exportación con audio. Mide el tiempo del worker con el modelo ya cargado y por separado el coste de la primera descarga.
