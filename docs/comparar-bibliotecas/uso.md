# Comparar bibliotecas

Podés comparar los archivos de tus carpetas locales con una o dos colecciones de música guardada. No hace falta instalar Spotify AM Sync. La función solo lee las fuentes. Agrupar y separar versiones modifica el resultado guardado en Crate.

## Primer uso

1. Abrí **Library → Comparar**, debajo de **Duplicados**. También podés administrar las fuentes desde **Preferencias → Bibliotecas → Administrar fuentes**.
2. Elegí **Conectar** o importá una copia. Se puede usar una cuenta y una exportación de otro servicio a la vez.
3. Una vez que se completa la lectura, abrí **Faltan en local** para ver qué canciones guardaste en una plataforma y todavía no tienen un archivo equivalente en Crate.
4. Para renovar los datos, usá **Actualizar**. Se releen los archivos indexados y las cuentas activas. Una exportación conserva su fecha y se renueva con **Reemplazar copia**.

### Spotify

La conexión usa los [Me gusta de la cuenta](https://developer.spotify.com/personal/documentation/web-api/reference/get-users-saved-tracks). Las canciones que solo figuran en un álbum guardado o en una playlist quedan fuera de esta colección.

La app de Spotify autorizada para esta integración debe tener registrada la siguiente [URI de redirección](https://developer.spotify.com/personal/documentation/web-api/concepts/redirect_uri).

```text
http://127.0.0.1:47129/callback
```

Ingresá el **Client ID público** en Crate y seleccioná **Abrir Spotify**. Completá la autorización en el navegador. Crate usa [PKCE](https://developer.spotify.com/personal/documentation/web-api/concepts/authorization-code-pkce-flow) con el permiso `user-library-read`. Nunca pegues un secreto de cliente ni un token. Si el equipo no dispone de almacenamiento seguro, la sesión es temporal.

Para usar una copia, solicitá los [datos de tu cuenta](https://support.spotify.com/es/article/understanding-your-data/), descomprimí el paquete y elegí **Importar JSON**. Seleccioná el archivo de Tu biblioteca, normalmente `YourLibrary.json`. El historial de escucha y las playlists no sirven para determinar qué canciones guardaste. Si el archivo no incluye duración o identificadores de grabación, puede haber más coincidencias para revisar.

### Apple Music

En macOS 14 o posterior, elegí **Conectar → Dar permiso**. El lector usa [MusicKit](https://developer.apple.com/documentation/musickit/musiclibraryrequest) para consultar la biblioteca que ve Música en esa Mac. Incluye pistas sin marcar como favoritas y puede incluir archivos propios. No consulta todo el catálogo de Apple. Si falta contenido, comprobá primero que aparezca en la app Música y actualizá la comparación.

En cualquier plataforma podés importar un archivo de Música. En la Mac usá [Archivo → Biblioteca → Exportar biblioteca](https://support.apple.com/es-es/guide/music/mus27cd5060f/1.7/mac/27). En Crate elegí **Importar XML**. Para evitar que una playlist suelta produzca falsos faltantes, se comprueba que el documento contenga la lista maestra de la biblioteca.

## Qué indican los resultados

| Marca | Significado |
| --- | --- |
| ✓ | Se encontró la grabación en esa colección. |
| — | No se encontró una copia en la colección leída. |
| ? | Hay una posible coincidencia que necesita revisión. |
| … | No se pudo verificar la fuente. Se desactivan los filtros que necesitan confirmar su ausencia. |

**Solo en local** se refiere a las fuentes activas. Al pausar una cuenta, su columna desaparece. **Más filtros** permite identificar ausencias por plataforma, las grabaciones que coinciden en todas las fuentes y las revisadas manualmente. Los filtros pueden superponerse. El reloj muestra la última lectura por fuente.

Abrí una fila para comparar versiones, duraciones, álbumes e ISRC disponibles. **Es la misma** agrupa las versiones y **Son distintas** las separa. Podés dejar la decisión para más tarde, deshacerla enseguida o usar **Revisadas → Volver a revisar**. Los controles de búsqueda **Aquí** y las flechas del teclado permiten recorrer el resultado.

Si una fuente no responde, revisá el aviso y el último resultado completo. Reconectá la cuenta o el disco antes de actualizar. Si el último escaneo local falló, repetilo desde Preferencias. Una conexión nueva o la sustitución de una copia reinicia las decisiones de esa fuente. Cancelar la elección de un archivo o una lectura conserva el informe anterior.

## Datos y permisos

- Entran en la comparación local los archivos indexados en carpetas de tipo biblioteca. Se excluyen respaldos, OneDrive y dispositivos. Los ISRC se extraen de las etiquetas disponibles sin modificar los archivos. Si se cambian etiquetas o se reemplaza una grabación, puede hacer falta revisar su coincidencia de nuevo.
- El proceso principal gestiona la autorización. El comparador local recibe metadatos de canciones y decisiones. Las rutas locales, el audio y las credenciales quedan fuera del motor de comparación. Crate no envía el inventario local a las plataformas.
- `comparison.sqlite`, dentro de los datos privados de Crate, conserva las lecturas, el resultado completo anterior cuando corresponde, las decisiones y la caché local de ISRC. Los metadatos de las plataformas no se agregan a la biblioteca reproducible, a los respaldos portátiles ni a los dispositivos.
- **Pausar** mantiene los datos y deja la fuente fuera de la comparación. **Desconectar** elimina su copia y sus decisiones de Crate. En Spotify también se elimina la sesión local. Los permisos concedidos en el sistema o en el proveedor se administran allí.
- Las importaciones admiten hasta 128 MB por archivo. Los datos incompletos, los documentos incompatibles o una biblioteca que supere los límites del lector no sustituyen una lectura completa por resultados truncados.

## Verificación de desarrollo

Se necesitan Node 22 con soporte para TypeScript, Rust 1.88 o posterior y, en macOS, Xcode con SDK de macOS 14 o posterior. Para distribuir paquetes Mac de ambas arquitecturas, instalar los destinos Rust `aarch64-apple-darwin` y `x86_64-apple-darwin`. El Client ID público puede preconfigurarse con `CRATE_SPOTIFY_CLIENT_ID` al compilar. Antes de distribuir, comprobar las [condiciones del proveedor](https://developer.spotify.com/policy) y el [nivel de acceso de la app](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers).

```sh
npm run build
npm run typecheck
npm test
npm run test:integration
cargo test --locked --manifest-path native/comparison/Cargo.toml
node --experimental-strip-types scripts/comparison/spotify-smoke.mjs
node --experimental-strip-types scripts/comparison/benchmark.mjs
npm run smoke:comparison
```

La prueba de OAuth usa el puerto local de la aplicación y respuestas ficticias. La medición de escala usa colecciones sintéticas ya leídas. La prueba de Electron requiere un entorno gráfico y usa una ventana oculta y un perfil temporal. La validación de cuentas reales requiere completar el consentimiento del proveedor y cotejar el informe con colecciones conocidas.

[Plan y criterios de aceptación](plan.md) · [Prototipo con datos ficticios](mock.html)
