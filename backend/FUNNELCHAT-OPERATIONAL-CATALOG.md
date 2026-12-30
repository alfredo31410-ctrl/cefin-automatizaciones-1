# V3.2F.1 · Catálogo multilínea y grupos operativos

En **Integraciones → Funnelchat**, selecciona la línea que contiene la conexión física y pulsa **Consultar catálogo operativo**. La consulta comparte el descubrimiento paginado y las comprobaciones del Preview. Muestra grupos registrados visibles desde la conexión, visibles sin registro y el total registrado fuera de la vista del dispositivo. La conexión muestra su alias y los últimos cuatro dígitos cuando Funnelchat los devuelve.

El formato esperado es `TEMA - TIPO DE EVENTO - [FECHA ISO opcional] - GNN - LÍNEA`, por ejemplo `ABC del ECG - Clase Gratis - 2027-01-12 - G01 - DOCLEVEL`. Clase Gratis, Taller, Curso y Reto describen el evento. Preventa, Venta, Retargeting y Calentamiento siguen siendo etiquetas de automatización. Las líneas se resuelven por slug. Los nombres históricos carecen de sugerencia automática. Una sugerencia requiere confirmación humana. Si contradice un vínculo confirmado, se bloquea la operación.

- **Activo** indica disponibilidad en el directorio de la línea. La fila operativa aparece en **Grupos** bajo esa línea.
- **Pertenencia confirmada** identifica la decisión auditada de vínculo lógico. La conexión física puede seguir siendo CELIC aunque la línea operativa sea otra.
- **Confirmado para WhatsApp real** proviene exclusivamente de la aprobación de envío existente. El vínculo operativo jamás crea esa aprobación. Las restricciones de envío anteriores siguen aplicando.

## Integración posterior a revisión

1. Respalda la base autorizada y conserva una huella del historial. Aplica únicamente `0006_operational_group_assignments.sql` sobre el esquema que ya tiene `0005`. Es una migración aditiva y no rellena ni reescribe filas previas.
2. Actualiza API y frontend juntos. Mantén `FUNNELCHAT_PILOT_DELIVERY_ENABLED=false`, D.4, sync masivo y MCP apagados. Arranca sin workers de entrega.
3. Para una revisión posterior autorizada, habilita únicamente la API de lectura y carga una credencial con permiso de lectura de números y grupos. Mantén `FUNNELCHAT_OPERATIONAL_LINK_ENABLED=false` mientras revisas resultados. El catálogo solo se consulta a petición.
4. En una ventana aprobada de vínculo local, habilita `FUNNELCHAT_OPERATIONAL_LINK_ENABLED=true` con el sync masivo apagado. Un ADMIN explícito de la línea física y de la línea destino elige un grupo y confirma su pertenencia. El servidor vuelve a leer el catálogo y verifica registro, UID y dispositivo. El vínculo es idempotente, no llama endpoints de escritura de Funnelchat y registra el actor. Un UID ambiguo, un nombre duplicado, una identidad parcial o un grupo existente en otra línea requieren revisión.
5. Deshabilita el flag de vínculo al cerrar la ventana. El sync anterior rechaza conexiones con grupos de otra línea o con aprobaciones protegidas.

## Pruebas

En PostgreSQL local desechable, distinto del puerto 5433 y con una base nueva `cefin_f1_*`, aplica las migraciones y configura `OPERATIONAL_TEST_DATABASE_URL`. Ejecuta `npm.cmd --prefix backend run test`. Los stubs cubren cuatro líneas, formato nuevo y antiguo, ausencia de permiso, conflictos, vínculo concurrente sin duplicar, separación de las aprobaciones de WhatsApp y preservación de intentos representativos D.4/E.1/E.2.
