# CEFIN Automatizaciones

Aplicación interna multilínea para crear, revisar y procesar de forma simulada secuencias programadas. V3.2A agrega la infraestructura OAuth/MCP headless sin habilitar Funnelchat ni envíos reales.

> Esta versión no envía mensajes reales. El Worker usa exclusivamente `MockMessagingProvider`; el cliente MCP solo puede activarse explícitamente en la API y permanece deshabilitado por defecto.

## Arquitectura

```text
Navegador
   │ HTTPS y cookie HttpOnly de primera parte
   ▼
Next.js / Vercel (UI + BFF /api/backend)
   │ HTTPS
   ▼
Fastify 5 / Railway (API /api/v1)
   │ DATABASE_URL privada
   ▼
PostgreSQL / Railway
   ▲
   │ polling + transacciones
   │
Node.js / Railway (Worker independiente)
```

El navegador nunca se conecta a PostgreSQL. El BFF de Next.js reenvía las solicitudes a la API y evita depender de cookies de terceros entre los dominios `vercel.app` y `railway.app`. La API conserva CORS con `APP_ORIGIN` exacto y `credentials: true` para clientes autorizados.

La API versionada, los UUID estables, el dominio fuera de React y `EventLog` mantienen abierta la posibilidad de consumidores futuros como Tráfico OS. No existe integración, tabla, webhook ni API key de Tráfico OS en esta fase.

## Autenticación y autorización

- Las contraseñas se almacenan con Argon2id; nunca en texto plano.
- Cada login crea un token aleatorio nuevo. Solo su hash SHA-256 se guarda en `sessions`.
- La cookie `cefin_session` es `HttpOnly`, `SameSite=Lax`, `Path=/`, tiene vencimiento y usa `Secure` en producción.
- Logout revoca la sesión en PostgreSQL y elimina la cookie.
- El login está limitado a 5 intentos por 15 minutos por la configuración de Fastify.
- Los errores de credenciales no revelan si el correo existe.

`user_lines` controla el acceso por línea:

- `ADMIN`: administra líneas y automatizaciones. El primer administrador recibe acceso a todas las líneas existentes.
- `OPERATOR`: administra automatizaciones en sus líneas asignadas.
- `VIEWER`: consulta únicamente sus líneas asignadas.

La autorización se aplica en Fastify mediante una capa centralizada. La UI oculta acciones no permitidas, pero eso no sustituye el control server-side.

## Desarrollo local

Requisitos: Node.js 20 o superior y PostgreSQL.

Frontend:

```powershell
npm install
Copy-Item .env.example .env.local
npm run dev
```

Backend, en otra terminal:

```powershell
cd backend
npm install
Copy-Item .env.example .env
npm run db:migrate
npm run dev
```

Worker local, solo contra una base local o de pruebas explícita:

```powershell
cd backend
$env:DATABASE_URL="postgresql://localhost/cefin_local"
npm run worker:dev
```

El Worker nunca incluye una URL de producción por defecto. No lo ejecutes localmente contra Railway para QA.

En macOS/Linux usa `cp` en lugar de `Copy-Item`. El frontend abre en `http://localhost:3000` y la API en `http://localhost:3001`.

No existe fallback silencioso a JSON. Si la API falla, la interfaz muestra un error. `JsonAppRepository` y los datos demo se conservan como legado explícito; ninguno es la fuente de datos del frontend productivo. El contrato de mensajería legado del frontend fue eliminado para mantener un único contrato productivo en el backend. `MockMessagingProvider` continúa siendo el único provider de envío y nunca realiza I/O externo.

## Worker y delivery V3.1

El Worker es un proceso Node.js independiente de Fastify. Consulta periódicamente PostgreSQL y procesa únicamente triggers `PENDING` cuyo `scheduled_at <= now()` y cuya automatización está `ACTIVE` o `SCHEDULED`.

```text
Trigger:         PENDING → PROCESSING ───────────────→ SENT / FAILED
DeliveryAttempt:           CREATED → SUBMITTING → ACCEPTED / PENDING
                                                   └→ COMPLETED / FAILED
```

- La reclamación ocurre en una transacción con `SELECT … FOR UPDATE SKIP LOCKED` y cambio inmediato a `PROCESSING`.
- `TRIGGER_CLAIMED` se registra en la misma transacción de reclamación.
- Solo después del claim se cargan y validan automatización, grupos y metadata del adjunto.
- Los grupos deben existir, estar activos y pertenecer a la línea de la automatización.
- Cada operación lógica crea un `DeliveryAttempt` con clave estable `trigger + provider + attempt`; PostgreSQL impide duplicados por esa clave.
- Una aceptación asíncrona deja el trigger en `PROCESSING`; solo una entrega `COMPLETED` lo cambia a `SENT`.
- Los identificadores y estados libres del provider se conservan fuera del catálogo interno mediante `rawProviderStatus` y metadata acotada.
- El provider mock es determinista. La simulación forzada de fallo solo se inyecta desde pruebas.
- Un fallo individual marca la entrega y el trigger como `FAILED`, registra un evento neutral `DELIVERY_FAILED` y no detiene los demás trabajos.
- `CANCELLED`, `SENT` y `FAILED` nunca se reclaman automáticamente. V2.2 no implementa retries.
- No hay retry ni recuperación automática de trabajos atascados. Un intento que ya no está en `CREATED` no vuelve a invocar al provider automáticamente.

El Worker compara valores `Date` contra columnas PostgreSQL `timestamptz`. La UI convierte `America/Mexico_City` a un ISO con offset antes de enviarlo; el contenedor no hace comparaciones con strings locales.

## Variables

Frontend/Vercel:

```dotenv
NEXT_PUBLIC_API_URL=http://localhost:3001
```

En Vercel, `NEXT_PUBLIC_API_URL` debe apuntar al dominio público HTTPS de la API Railway.

Backend/Railway:

```dotenv
DATABASE_URL=
APP_ORIGIN=http://localhost:3000
PORT=3001
NODE_ENV=development
SESSION_TTL_HOURS=8
SESSION_COOKIE_SECURE=false
WORKER_POLL_INTERVAL_MS=5000
WORKER_BATCH_SIZE=10
FUNNELCHAT_MCP_URL=
FUNNELCHAT_MCP_ENABLED=false
FUNNELCHAT_OAUTH_CALLBACK_URL=
FUNNELCHAT_OAUTH_CLIENT_NAME=CEFIN Automatizaciones
FUNNELCHAT_OAUTH_CLIENT_METADATA_URL=
MCP_CREDENTIALS_ENCRYPTION_KEY=
MCP_OAUTH_STATE_TTL_SECONDS=600
MCP_CONNECT_TIMEOUT_MS=15000
MCP_REQUEST_TIMEOUT_MS=30000
MCP_OAUTH_ALLOWED_ISSUERS=
```

En Railway:

- `DATABASE_URL`: referencia privada al PostgreSQL del proyecto.
- `APP_ORIGIN`: dominio HTTPS exacto del frontend Vercel; no usar `*`.
- `NODE_ENV=production`.
- `SESSION_TTL_HOURS`: duración de sesión; 8 por defecto.
- `SESSION_COOKIE_SECURE` es opcional. En producción ya se activa por defecto; no debe forzarse a `false`.
- `WORKER_POLL_INTERVAL_MS`: espera entre ciclos del Worker; 5000 ms por defecto, mínimo 1000.
- `WORKER_BATCH_SIZE`: máximo de triggers reclamados por ciclo; 10 por defecto.
- `FUNNELCHAT_MCP_ENABLED`: debe continuar en `false` hasta la prueba OAuth controlada.
- `MCP_CREDENTIALS_ENCRYPTION_KEY`: clave base64 de 32 bytes, server-side y nunca versionada.
- Los tokens OAuth y el PKCE verifier se guardan cifrados; ninguna variable MCP es necesaria para el Worker en V3.2A.

No se requiere `SESSION_SECRET`: la sesión no contiene datos firmados en el cliente; usa un token opaco aleatorio cuyo hash vive en PostgreSQL.

## Migraciones y primer administrador

Las migraciones nunca se ejecutan al iniciar la API. `0000`, `0001` y `0002` permanecen sin cambios; `0002` ya fue aplicada y verificada en producción. V3.2A genera `0003`, que debe revisarse y aplicarse manualmente en una fase posterior:

```powershell
npm --prefix backend run db:migrate
```

La migración V3.2A `0003` agrega únicamente almacenamiento cifrado OAuth, flujos temporales y estado de autorización. No borra datos, no requiere volver a ejecutar el seed y no ha sido aplicada a Railway por este cambio.

Después de aplicar `0001`, crea o actualiza explícitamente el primer administrador con variables temporales seguras:

```powershell
$env:ADMIN_EMAIL="administrador@dominio.com"
$env:ADMIN_NAME="Nombre del administrador"
$env:ADMIN_PASSWORD="una-frase-segura-de-12-o-mas"
npm --prefix backend run admin:create
Remove-Item Env:ADMIN_EMAIL, Env:ADMIN_NAME, Env:ADMIN_PASSWORD
```

El script normaliza el correo, genera el hash Argon2id, es idempotente por correo, activa la cuenta y asigna `ADMIN` en todas las líneas actuales. Nunca imprime la contraseña.

## API v1

Públicos:

```text
GET  /health
POST /api/v1/auth/login
POST /api/v1/auth/logout
GET  /api/v1/auth/me
GET  /api/v1/integrations/funnelchat/oauth/callback
```

Protegidos:

```text
GET    /api/v1/lines
POST   /api/v1/lines
PATCH  /api/v1/lines/:lineId
GET    /api/v1/lines/:lineId/groups
GET    /api/v1/lines/:lineId/automations
GET    /api/v1/lines/:lineId/events
GET    /api/v1/automations/:id
POST   /api/v1/automations
PATCH  /api/v1/automations/:id
POST   /api/v1/automations/:id/duplicate
POST   /api/v1/automations/:id/pause
POST   /api/v1/automations/:id/resume
POST   /api/v1/automations/:id/cancel
POST   /api/v1/automations/:id/triggers/:triggerId/simulate
POST   /api/v1/integrations/funnelchat/oauth/start
POST   /api/v1/integrations/funnelchat/oauth/revoke
```

Crear, editar, duplicar, pausar, reactivar y cancelar se persiste en PostgreSQL y genera eventos con el usuario actuante. La simulación de un trigger solo cambia su estado; no entrega mensajes.

## Despliegue manual del Worker en Railway

Crear manualmente un servicio nuevo desde el mismo repositorio GitHub. No reutilizar el servicio HTTP de la API.

```text
Service name: Worker
Root Directory: /backend
Build Command: npm run build
Start Command: npm run worker:start
```

Variables del servicio:

```dotenv
DATABASE_URL=${{Postgres.DATABASE_URL}}
WORKER_POLL_INTERVAL_MS=5000
WORKER_BATCH_SIZE=10
NODE_ENV=production
```

La referencia exacta de `DATABASE_URL` puede variar según el nombre del servicio PostgreSQL en Railway; debe apuntar al mismo PostgreSQL privado que usa la API. El Worker no necesita dominio público, puerto, CORS, `APP_ORIGIN` ni variables de sesión.

V3.2A requiere aplicar manualmente `0003` antes de habilitar sus rutas en Railway. No se ejecutan migraciones ni seed al iniciar API o Worker.

## Directorio Funnelchat por API pública (V3.2B)

- `FUNNELCHAT_API_ENABLED` habilita discovery y preview para un ADMIN autenticado. `FUNNELCHAT_GROUP_SYNC_WRITE_ENABLED` controla adicionalmente el sync legado. Ambos inician apagados.
- `GET /api/v1/messaging/funnelchat/devices` lista los dispositivos de la clave con teléfono enmascarado. `POST /api/v1/messaging/connections/:connectionId/sync-groups/preview` valida el dispositivo y compara su catálogo con la línea de la conexión. Ambas rutas omiten la escritura de último uso de sesión y no generan eventos ni cambios de dominio.
- El listado se valida por página y por dispositivo. Errores de paginación o de proveedor interrumpen la vista previa. Catálogo vacío, duplicados, conflictos, sugerencias y ausencias impiden recomendar una aplicación.
- Para una lectura local sin PostgreSQL, `npm --prefix backend run funnelchat:directory -- devices` y después `npm --prefix backend run funnelchat:directory -- groups <deviceId>`. Carga la clave solo en el entorno local. El listado de grupos imprime nombres e identificadores para revisión local.
- La vista previa HTTP requiere una conexión ya aprovisionada en una base de QA y devuelve sugerencias. No existe un endpoint de confirmación ni un botón para aplicar.

## Aprovisionamiento administrativo de conexiones

Desde la raíz del repo, configura `DATABASE_URL` para el entorno de QA y verifica el destino antes de usar la CLI. Ejemplo con identificadores ficticios:

```powershell
npm --prefix backend run messaging:connection:provision -- --line linea-qa --provider FUNNELCHAT --connection-type QR --external-device-id dev_fixture
```

- La simulación consulta la línea por slug y devuelve `WOULD_CREATE`, `EXISTS` o `CONFLICT`. Para escribir, añade `--apply` desde una terminal interactiva y escribe exactamente `PROVISION` después de revisar el plan.
- La creación devuelve `CREATED`, `connection.id` y `eventCreated: true`. Repetir la operación con la misma configuración devuelve `EXISTS`, el mismo UUID y `eventCreated: false`. Una conexión incompatible o un dispositivo asignado a otra línea requiere revisión.
- `--external-account-id` es opcional. Los tipos admitidos son `QR`, `CLOUD_API` y `OTHER`. Para confirmar la modalidad por separado, usa el panel de Funnelchat o el campo `connection` de la lectura `devices.retrieve(deviceId)` del SDK. El SDK distingue `qr`, `coexistence`, `dedicated` y `null`. Confirma la modalidad explícita si el campo falta o si el número tiene varios métodos. La CLI de aprovisionamiento no llama al SDK.
- La conexión queda `ACTIVE` y `UNAUTHORIZED` para OAuth MCP. La API key se configura por separado en el backend. La creación de la conexión por sí sola no habilita el API, el sync ni el envío.
- Códigos de salida: `0` para simulación válida, `CREATED` o `EXISTS`, `1` para fallo técnico y `2` para conflicto, configuración inválida o confirmación ausente.

## Funnelchat OAuth/MCP preparado

- `MessagingConnection` vincula una línea con provider, dispositivo/cuenta externos y una referencia opaca a credenciales server-side. No almacena tokens MCP en texto plano.
- Los grupos conservan por conexión el ID externo, UID y dispositivo de Funnelchat. El sync legado rechaza catálogos vacíos y puede marcar ausencias de un catálogo no vacío como inactivas. La vista previa solo las señala para revisión.
- `FunnelchatTransport.listGroups()` es el límite read-only del sync legado y cuenta con un adaptador de API pública. MCP y Private API FC-1993 son vías separadas.
- No existe adaptador real configurado, endpoint de sincronización público ni llamada automática. Las pruebas usan fakes sin red.
- El SDK oficial `@modelcontextprotocol/client` está fijado exactamente en `2.4.0`; usa Streamable HTTP y negociación de versión `auto`.
- `OAuthClientProvider` persiste discovery, client registration y tokens en envelopes AES-256-GCM. `state` se almacena como SHA-256, PKCE se cifra y cada flujo tiene TTL y uso único.
- El callback acepta solo parámetros OAuth conocidos, valida issuer y redirige a destinos fijos. Nunca devuelve tokens al frontend.
- La allowlist MCP contiene únicamente `check_account_health` y `list_groups`; las tools de escritura se bloquean antes de invocar el SDK.
- Las pruebas de PRM, metadata, DCR, CIMD, PKCE, refresh y Streamable HTTP usan servidores simulados mediante `fetch` inyectado y cero red externa.
- La futura salida por Funnelchat será inicialmente solo texto. `attachmentMetadata` se conserva, pero uploads, audio, video e imágenes quedan fuera de V3.1.

## Calidad

Frontend:

```powershell
npm run lint
npx tsc --noEmit
npm run build
```

Backend:

```powershell
npm --prefix backend run lint
npm --prefix backend run typecheck
npm --prefix backend run test
npm --prefix backend run build
```

La integración PostgreSQL se habilita únicamente con `TEST_DATABASE_URL`; se omite sin esa variable para no conectarse accidentalmente a infraestructura externa. Incluye una prueba concurrente de reclamación real y limpia sus fixtures al finalizar.

## Límites deliberados de V3.2A

- No hay provider real activo en el Worker, autorización Funnelchat ejecutada, escritura Funnelchat, envío WhatsApp ni uploads.
- No hay reintentos automáticos ni recuperación automática de `PROCESSING` atascados.
- Los adjuntos conservan solo `attachmentMetadata`; no hay storage.
- No hay tokens en frontend o `localStorage`, IA, n8n, Supabase ni Tráfico OS.
- La migración `0003`, la configuración Railway y cualquier autorización/sincronización real son pasos manuales futuros, posteriores a revisión.
