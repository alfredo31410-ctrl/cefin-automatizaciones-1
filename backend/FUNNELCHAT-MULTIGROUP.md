# V3.2E.2 · Entregas por destino

Los clientes que declaran `pilotVersion: 2` en la creación en modo real usan la cola multigrupo. El formulario nuevo usa esa versión. Una automatización nueva conserva una línea, una etiqueta y sus horarios independientes. Cada horario genera una entrega por grupo confirmado, hasta 10 grupos o 100 entregas por automatización. El formulario guarda borradores en simulación.

## Integración después de aprobar E.1

1. Revisa e integra los cambios desde la copia aislada. Aplica `0005_pilot_destination_delivery.sql` sobre el esquema E.1 en el entorno autorizado y actualiza API, frontend y todos los workers juntos. Un worker anterior no conoce la marca `multi_pilot`. Las filas existentes quedan con `multi_pilot=false`, y los intentos históricos conservan su formato.
2. Mantén `FUNNELCHAT_PILOT_DELIVERY_ENABLED=false` durante la integración. El límite E.2 por dispositivo público se guarda en PostgreSQL y se comparte entre workers E.2. Por defecto son 15 segundos entre envíos. `FUNNELCHAT_PILOT_DEVICE_INTERVAL_MS` admite de 1000 a 300000 ms. Una respuesta 429 con `Retry-After` amplía la espera para el siguiente destino. Los envíos de los formatos anteriores conservan su comportamiento. Cierra el trabajo E.1 antes del ensayo E.2 para que no se intercalen ambos formatos en el dispositivo.
3. Vuelve a verificar permisos por línea, grupos confirmados, identidad QR y clave dedicada sin **Manage groups**. Habilita el flag solo para una ventana aprobada. Los resultados inciertos requieren revisión manual. Cancelar la automatización bloquea destinos sin reclamar. Las acciones ya iniciadas siguen hasta que resulte posible reconciliarlas.

## Pruebas sin servicios externos

- Para la integración, usa una base nueva y desechable `cefin_e2_*` en un puerto distinto de 5433. Aplica las migraciones en esa base y pasa su URL como `MULTI_PILOT_TEST_DATABASE_URL`. Usa otra base desechable `cefin_e1_*` para `PILOT_TEST_DATABASE_URL`.
- Para la demo usa otra base nueva `cefin_e2_browser`. Tras migrarla, ejecuta desde `backend` **npx.cmd tsx test/multi-pilot-browser-fixture.ts** con `MULTI_PILOT_TEST_DATABASE_URL` apuntando a esa base. El backend arranca en 32981 y todas las peticiones del SDK se resuelven en memoria. El endpoint temporal de control del reloj aparece en la salida de ese proceso y solo existe en la fixture.
- En la raíz, compila el frontend con `NEXT_PUBLIC_API_URL=http://127.0.0.1:32981` y arráncalo con **npx.cmd next start --hostname 127.0.0.1 --port 32982**. Entra con `operador-e2@example.invalid` / `fixture-e2-password`, selecciona **CEFIN QA Alfa** y **CEFIN QA Beta** y programa dos mensajes con fechas futuras distintas. Avanza el reloj de la fixture al primer horario y luego en intervalos de 15 s para completar la acción de Alfa y fallar la de Beta. Cancela antes de avanzar al segundo horario. El contador del stub conserva dos POST y el detalle muestra los otros dos destinos como cancelados.
