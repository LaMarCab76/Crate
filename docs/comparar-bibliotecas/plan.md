# Comparar bibliotecas en Crate

**Diseño aprobado · 1 de enero de 2027 · [Mock interactivo](mock.html) · [Guía de la implementación](uso.md)**

¿Qué canciones tengo guardadas en Spotify o en Apple Music y todavía me faltan en disco? ¿Cuáles conservo solo en Crate? La vista responde por grabación y permite resolver diferencias de edición. El usuario puede conectar una cuenta o las dos. La comparación se hace en su equipo.

## Decisión propuesta

Integrar la función en Crate, con una primera versión para macOS que se pueda usar sin instalar Spotify AM Sync. Reutilizar el comparador en Rust y adaptar los lectores de cada servicio. Crate pide su propio permiso y administra su propia sesión. Para Windows y Linux se conserva el mismo motor y se valida el acceso a Apple Music por separado.

El mock funciona con datos ficticios en memoria, sin credenciales, acceso a archivos de música ni conexiones de red. Los controles debajo de la ventana pertenecen a la demostración. Elegí **Primera conexión** para probar el alta o **Lectura incompleta** para ver cómo se evita marcar ausencias falsas.

La primera versión para macOS lleva **6 a 8 jornadas estimadas**, sujetas a la validación de acceso. La [política de Spotify](https://developer.spotify.com/policy) es la principal incertidumbre. El plan separa la prueba del comparador con datos sintéticos de la habilitación de cada servicio.

## Recorrido propuesto

1. En **Library → Comparar**, debajo de **Duplicados**, se ve la biblioteca local y se elige qué cuenta conectar. **Fuentes** abre el mismo panel que **Preferencias → Bibliotecas → Fuentes de comparación**.
2. Cada fuente explica qué lee. Se puede pausar su participación sin cerrar la sesión. Desconectar requiere confirmación y elimina en Crate el acceso, la copia de metadatos y las decisiones que dependan de esa cuenta.
3. **Actualizar** lee las colecciones seleccionadas, indica el avance y permite cancelar. Si hay un resultado anterior, sigue disponible con su fecha mientras avanza la nueva lectura.
4. La tabla muestra cada canción con artista, álbum cuando hay espacio, estado por fuente y resultado. Permite buscar por título, artista o álbum, ordenar y filtrar. La búsqueda actúa sobre el resultado sin enviar consultas a los catálogos.
5. Una fila abre el detalle con las versiones, su duración y el motivo de la coincidencia. En **Por revisar** se puede elegir **Es la misma**, **Son distintas** o **Más tarde**. **Deshacer** revierte la última elección. **Más filtros → Revisadas** permite volver a revisar después.
6. El reloj de la barra superior resume el último intento, la cobertura por fuente y los pendientes. Una lectura parcial ofrece **Reintentar** o **Reconectar**. Una ausencia requiere evidencia suficiente.

### Qué incluye cada columna en la primera versión

| Fuente | Se cuenta como presente | Fuera del alcance inicial |
| --- | --- | --- |
| Local | Archivos indexados en las carpetas locales de Crate con rol de biblioteca. Se conservan los identificadores de todas las copias de una grabación. | Respaldos, dispositivos, OneDrive y rutas fuera de las raíces registradas. |
| Spotify | Canciones guardadas en **Me gusta**. | Canciones que están únicamente en playlists o álbumes guardados, historial, episodios y búsquedas en el catálogo. |
| Apple Music | Todas las canciones visibles en la biblioteca de Música autorizada, incluidas las que no son favoritas. Se identifica si una pista solo tiene ID de biblioteca. | Catálogo completo, historial y canciones que figuran únicamente en una playlist externa a la biblioteca. |

**Guardada** significa que la fuente devolvió esa grabación dentro del alcance indicado. Es posible que una canción esté a la venta o disponible para escuchar y aparezca ausente en la colección del usuario. Una pista propia que aparece en Música tampoco demuestra que Apple ofrezca esa grabación en su catálogo.

La primera versión no crea playlists, sincroniza cuentas, descarga audio, reproduce música de las plataformas, edita etiquetas ni borra archivos. Las decisiones solo cambian la agrupación que muestra Crate.

## Cómo se interpreta el resultado

Se arma la unión de las colecciones leídas. Una fila representa una grabación o un grupo provisional que requiere revisión. Los totales por fuente cuentan canciones de esa colección y el total general cuenta grupos. No se suman los subtotales de las columnas.

| Filtro | Regla verificable |
| --- | --- |
| Todas | Todos los grupos con al menos una presencia conocida. |
| Faltan en local | Hay una presencia remota confirmada, la lectura local terminó y no se encontró una copia local ni hay una candidata pendiente de revisión. |
| Solo en local | Hay una copia local y todas las fuentes remotas incluidas confirmaron ausencia. |
| Por revisar | Hay versiones incompatibles, más de una candidata plausible o evidencia insuficiente para elegir entre candidatas. |
| En todas / En ambas | Hay presencia confirmada en cada fuente elegida. |
| Faltan en Spotify / Apple Music | La fuente indicada terminó de leerse y no hay coincidencia ni duda pendiente en ella. |
| Revisadas | Filas afectadas por una decisión manual vigente. Al separar dos versiones, ambas permiten reabrir la decisión. |

Los filtros se superponen. Por ejemplo, una canción presente solo en local puede faltar en cada cuenta. Un signo de verificación indica presencia, una raya indica ausencia confirmada, una pregunta indica revisión y los puntos indican **sin verificar**. Cada símbolo lleva texto accesible. Las columnas de cuentas en pausa desaparecen.

**Prueba rápida en el mock.** Con ambas cuentas hay 18 filas, 5 faltantes locales, 2 exclusivas locales y 2 por revisar. Abrí **Faro**. La pista de Apple Music dura 4:06 y dice «En vivo», mientras que la local y la de Spotify duran 3:48. **Son distintas** produce 19 filas, 6 faltantes locales y 1 pendiente. **Deshacer** restituye el estado inicial. Se puede repetir con **Lejos de casa** para ver el caso de dos ediciones con 6 segundos de diferencia.

## Arquitectura y reutilización

Referencias inspeccionadas en los checkouts de Crate `9013085` y Spotify AM Sync `f057e9c`, versión 0.12.0.

| Pieza | Reutilización y cambio |
| --- | --- |
| Biblioteca de Crate | [MetadataExtractor](../../electron/main/library/MetadataExtractor.ts) ya extrae título, artistas, álbum, duración e identificadores MusicBrainz. Agregar los ISRC válidos que entregue `music-metadata` en `extended_metadata`. Completar archivos ya importados en lotes de solo lectura y conservar los demás campos. Aplicar las [guardas de ruta y rol](../../electron/main/library/localLibraryTrackGuard.ts). |
| Emparejamiento | Extraer de `spotify-am-sync/crates/core/src/matching/{mod,title}.rs` la representación de una canción, normalización, clasificación y pruebas. Mantener una versión identificable, sus avisos de licencia y casos de referencia. Separar las llamadas de catálogo, los planes de sincronización y las operaciones de escritura. |
| Spotify | Aprovechar el manejo de páginas, errores y renovación de `crates/core/src/{webapi,auth,quota}.rs` como referencia. La lista actual de permisos incluye escritura. Implementar una autorización propia limitada a `user-library-read`. |
| Apple Music | Adaptar el recorrido paginado de `crates/app/swift/MusicBridge.swift`. Actualmente el recorrido de todas las canciones nutre un índice de identificadores. Debe producir también los metadatos de cada pista, incluso cuando falta el ID de catálogo. |
| Interfaz | Agregar `comparison` a [navegación](../../electron/renderer/src/runtime/navigation.ts), [App](../../electron/renderer/src/App.tsx), [barra lateral](../../electron/renderer/src/components/Sidebar.tsx) y [barra de herramientas](../../electron/renderer/src/components/Toolbar.tsx). Usar [SettingsView](../../electron/renderer/src/views/SettingsView.tsx), [ModalShell](../../electron/renderer/src/components/ModalShell.tsx) y el centro de actividad. Compatibilidad con Glass, Classic y temas claro y oscuro. |

### Separación de responsabilidades

- **Comparador portátil.** Extraer una biblioteca Rust pequeña y versionada. Proponer un proceso auxiliar empaquetado con Crate que recibe lotes de metadatos por entrada estándar y devuelve identificadores, motivos y progreso. Validar primero tamaño, tiempos de arranque y firma. El auxiliar de comparación no recibe credenciales, audio ni rutas. Evitar depender de la ubicación de otro repositorio en la Mac. La extracción inicial debe poder hacerse sin editar ni desplegar Spotify AM Sync.
- **Proceso principal.** Coordina permisos, conexiones, lecturas, cancelación y persistencia. El adaptador Swift solo se carga en macOS compatible. El acceso a las cuentas queda fuera del renderer. El [cliente de OneDrive](../../electron/main/cloud/OneDriveAuth.ts) aporta un patrón de navegador externo y almacenamiento protegido.
- **Datos.** Usar una base SQLite separada en los datos privados de Crate para las ejecuciones, páginas provisionales, pistas por fuente y decisiones. Mantener `tracks` como biblioteca de audio reproducible. Los objetos remotos no entran en esa tabla, la cola, la limpieza de duplicados, [los respaldos portátiles](../../electron/main/services/LibraryBackup.ts) ni la sincronización de dispositivos.
- **Interfaz.** Exponer operaciones acotadas en [el contrato IPC](../../shared/types/ipc-contract.ts) y [preload](../../electron/preload/index.ts) para cuentas, iniciar, cancelar, leer resultados paginados, abrir detalle, decidir y revertir. Validar remitente y parámetros en [IPC seguro](../../electron/main/ipc/secureIpc.ts). Las interfaces personalizadas no reciben sesiones ni resultados por el permiso general de biblioteca.

## Reglas para una comparación confiable

1. **Fijar el alcance.** Asociar cada ejecución a una generación de la biblioteca local y a las cuentas y colecciones elegidas. Capturar por fuente sus IDs estables, el origen, título, artistas, álbum, duración en milisegundos, versión, ISRC si existe y clasificación de contenido si se conoce. Un campo desconocido sigue siendo desconocido.
2. **Leer por páginas.** Deduplicar reintentos por ID, verificar la continuidad de páginas y los totales disponibles. Si una fuente cambia durante la lectura, reintentar una vez o indicarla como incompleta. No enviar la lista local a los proveedores ni lanzar una búsqueda por cada archivo.
3. **Reducir candidatos.** Construir índices por ISRC, artista y título normalizados y rangos de duración. Reusar las ideas del [prefiltro de Crate](../../electron/main/duplicates/candidatePrefilter.ts) sin habilitar acciones de eliminación. «En vivo», «remix», «acústico», «remaster» y «radio edit» se conservan como calificadores. El título sin esos términos sirve para buscar, no alcanza para confirmar.
4. **Decidir.** Aplicar primero las elecciones manuales vigentes. En el caso automático, priorizar identificadores coincidentes con duración compatible. Si falta el código de grabación (ISRC) en algún lado, exigir una única candidata con título, artista principal y versión compatibles y una diferencia de hasta 3 segundos. Pedir revisión si hay ISRC contradictorios, versiones distintas, una edición explícita frente a una censurada, varias candidatas plausibles o un mismo ISRC con más de 10 segundos de diferencia. Estas reglas son más conservadoras que las del proyecto original.
5. **Verificar la tercera fuente.** Una coincidencia de A con B y de B con C no basta para unir A y C si hay evidencia contradictoria. Evitar adjudicar una misma pista a dos grupos. Conservar por separado la evidencia de cada copia y el tipo de coincidencia. La edición del álbum puede diferir de la grabación.
6. **Publicar el resultado.** Confirmar cada lectura completa de forma atómica. Un timeout, un permiso denegado, un disco ausente o una página faltante dejan esa fuente **sin verificar**. Mostrar una vista parcial solo con presencias comprobadas. El último resultado íntegro queda fechado y separado, sin mezclar datos viejos con nuevos. Cancelar descarta el intento. Una ejecución vieja nunca reemplaza a una más reciente.

Las decisiones se guardan por par de identidades, cuenta de origen y firma de los metadatos relevantes. Sobreviven a una actualización sin cambios. Se pide revisar de nuevo si cambia la grabación, se reemplaza el archivo o se modifica la evidencia decisiva. Una desconexión invalida el trabajo en curso para que una respuesta tardía no restaure datos eliminados.

## Accesos que hay que validar

**Spotify.** La [lectura de canciones guardadas](https://developer.spotify.com/personal/documentation/web-api/reference/get-users-saved-tracks) permite obtener «Me gusta» con `user-library-read`. Usar [Authorization Code con PKCE](https://developer.spotify.com/personal/documentation/web-api/concepts/authorization-code-pkce-flow) desde el navegador, verificar el estado de la solicitud y cerrar el callback local al terminar. Guardar la sesión en almacenamiento protegido por el sistema. Si no está disponible, ofrecer una sesión temporal. Respetar [límites y cuotas](https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal), en particular `Retry-After` y la pausa sin reintento automático ante `QUOTA_EXCEEDED`.

La [política de Spotify, sección III, puntos 5 y 13](https://developer.spotify.com/policy) restringe integrar contenido de otros servicios y analizar contenido de Spotify. La [actualización del 8 de diciembre](https://developer.spotify.com/blog/2026-12-08-updates-to-spotify-for-developers) indica la vigencia para nuevos desarrolladores desde el alta y para los existentes desde el 7 de enero de 2027. **Confirmar que el uso concreto esté permitido antes de habilitar la conexión directa**, incluso en pruebas con cuentas personales. Para distribuirla a terceros, verificar además los [requisitos de acceso público](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers). Tener acceso técnico o credenciales de otro proyecto no resuelve estas condiciones.

**Apple Music.** En macOS, comprobar en una app firmada el permiso [MusicAuthorization](https://developer.apple.com/documentation/musickit/musicauthorization), la [descripción de uso](https://developer.apple.com/documentation/bundleresources/information-property-list/nsapplemusicusagedescription) y la paginación de [MusicLibraryRequest](https://developer.apple.com/documentation/musickit/musiclibraryrequest). Probar sin el filtro de solo descargadas y con pistas propias sin equivalencia de catálogo. El puente de referencia apunta a macOS 14. Mantener Crate utilizable en equipos que no lo soporten. Revisar la sección MusicKit del [acuerdo de Apple](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/) para el uso de metadatos previsto. Para otros sistemas, evaluar [autorización web](https://developer.apple.com/musickit/) y [canciones de biblioteca](https://developer.apple.com/documentation/applemusicapi/get-all-library-songs). No distribuir una clave privada de desarrollador dentro de Electron.

**Si una conexión no está habilitada.** Mantener operativo el resto de las fuentes. Como alternativa explícita se puede comparar un archivo que el usuario elija, por ejemplo el [JSON de biblioteca de Spotify](https://support.spotify.com/es/article/understanding-your-data/) o el [XML exportado por Música en Mac](https://support.apple.com/es-es/guide/music/mus27cd5060f/1.7/mac/27). Identificarlo como una copia con fecha y alcance propios. No mostrar una exportación como una cuenta vinculada ni inferir ausencias de colecciones que el archivo no incluya. Esta variante es una opción de implementación fuera de la simulación del mock.

## Etapas y estimación

La estimación para macOS supone que se puede reutilizar el motor, que los permisos están disponibles y que se comparan canciones individuales. Los tiempos de respuesta o aprobación de terceros quedan fuera de esa cifra.

| Etapa | Esfuerzo | Condición de salida |
| --- | ---: | --- |
| 1. Validar alcance y acceso | ½–1 día | Diseño revisado, colecciones definidas, viabilidad de los conectores documentada y permisos mínimos acordados. El resto se puede desarrollar con datos sintéticos mientras se validan los accesos. |
| 2. Biblioteca y motor | 1½–2 días | Extracción de ISRC, índice local, motor reutilizable y pruebas de identidad y versiones. El proyecto compila sin un checkout vecino. |
| 3. Lectores y sesiones | 1½–2 días | Cada proveedor habilitado funciona de forma independiente, con paginación, renovación, cancelación y desconexión. Si un proveedor queda bloqueado se informa como pendiente. |
| 4. Experiencia en Crate | 1½ días | Preferencias, vista, filtros, detalle, decisiones, recuperación de errores y teclado conectados a datos reales o de prueba identificados. |
| 5. Validación y empaquetado | 1–1½ días | Compilación, pruebas de regresión, prueba del paquete firmado y evaluación con cuentas autorizadas. Se identifica cualquier validación aún pendiente. |

Para macOS, Windows y Linux, la estimación preliminar es **10 a 15 jornadas en total**. Revisarla después de validar el flujo web de Apple y el empaquetado del auxiliar. En una segunda etapa, incorporar las playlists elegidas por el usuario, las canciones de álbumes guardados y una vista de álbumes incompletos por edición. Cualquier escritura en servicios requiere un diseño separado.

## Pruebas para aceptar la función

| Caso | Resultado esperado |
| --- | --- |
| Cero, una y dos cuentas | Con cero se ofrece conectar. Con una aparece una sola columna remota. Pausar no revoca la sesión. Desconectar elimina los datos asociados y conserva la otra cuenta. |
| Alcance y duplicados | Una pista fuera de playlists o favoritos de Apple figura si está en la biblioteca. Una pista que solo está en una playlist de Spotify queda fuera de «Me gusta». Dos copias locales verificadas cuentan una vez. |
| Identidad | Cubrir ISRC coincidentes y contradictorios, tildes, invitados, títulos en otro alfabeto, remixes, ediciones en vivo, límites de 3 y 10 segundos y conflicto entre tres fuentes. Ninguna coincidencia ambigua se confirma sola. |
| Decisiones | Separar, agrupar, deshacer, reiniciar Crate y reabrir. Comprobar que una actualización inocua conserva la decisión y que un archivo reemplazado no la hereda. |
| Fallos | Simular 401, 403, 429, timeout en la última página, volumen desmontado, cambio de cuenta y cancelación. Ningún fallo genera exclusivas ni ausencias falsas. Se conserva la última lectura íntegra de las fuentes todavía autorizadas. |
| Privacidad y permisos | Verificar por instrumentación que se solicitan solo permisos necesarios y que no se emiten escrituras de biblioteca, rutas locales, secretos o listas de archivos a terceros. Revisar logs, respaldos, exportaciones, IPC y paquetes de interfaz. |
| Escala y reproducción | Medir con 10.000 y 50.000 elementos por fuente. Verificar paginación, tiempo, memoria, cancelación, desplazamiento virtualizado y reproducción local sin cortes. No hacer el producto cartesiano de las tres colecciones. |
| Apariencia y accesibilidad | Probar Glass y Classic, claro y oscuro, panel derecho abierto y cerrado, teclado completo, lector de pantalla, zoom y tamaños mínimos. Verificar foco tras cerrar un diálogo y estados comprensibles sin color. |

Ejecutar `npm test`, `npm run test:integration`, `npm run typecheck` y `npm run build`, además de las pruebas Rust y Swift que se incorporen. Comparar los resultados de las cuentas de prueba con un inventario conocido. Registrar por separado resultados simulados, pruebas de paquete y aceptación en cada plataforma real.

**Reversión.** Deshabilitar la vista y los lectores mediante una bandera de función, cancelar procesos y mantener disponible la biblioteca y el reproductor. La caché de comparación es descartable. El borrado de datos de una conexión se hace al desconectarla. Los campos opcionales de metadatos locales deben seguir siendo legibles por la versión anterior.
